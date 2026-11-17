// The thread of one paired device: each item sent to it or received from it.
//
// The manifest blob on the transfers row is the source of the item list.
// Both directions keep it, and it holds the text body of a text item.
// The transfer_items table is only an overlay: the receiver writes a row for
// each inbound item, but the sender writes one only for a quarantined item.
// A row, when present, gives the real state and dest path. Without a row,
// the state comes from the state of the whole transfer.
use crate::error::{CoreError, Result};
use crate::manifest::{ItemType, Manifest};
use crate::store::transfers::{ItemRow, TransferRow};
use crate::store::Db;
use std::collections::HashMap;

// A page never holds more than this many transfers.
pub const THREAD_MAX_LIMIT: u32 = 200;

// A page never holds more than this many bytes of wire JSON, except that it
// always holds 1 transfer. The daemon frame limit is 4 MiB. One raw byte
// becomes at most two JSON bytes (a quote or a backslash), so the budget is a
// quarter of the frame.
pub const THREAD_PAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadItem {
    pub transfer_id: [u8; 16],
    pub item_index: u32,
    pub outbound: bool,
    pub is_text: bool,
    pub name: Option<String>,
    pub size: Option<u64>,
    pub text: Option<String>,
    // One of the 6 item states. received is not a state.
    pub state: String,
    pub dest_path: Option<String>,
    // The picked file of a sent item. None for a received or a text item.
    pub source_path: Option<String>,
    // transfers.created_at, unix seconds.
    pub at: i64,
    // transfers.state. The UI reads it to show Waiting to send.
    pub transfer_state: String,
    pub error: Option<String>,
    // The item list of this transfer was cut to fit the page budget (A1).
    pub truncated: bool,
    // The text of this item was cut to fit the page budget (A2).
    pub text_truncated: bool,
    // The folder that this item belongs to. None for a loose item.
    pub group: Option<ThreadGroup>,
}

// The folder of an item in a sent folder. The sender writes attrs["group"]
// and attrs["path"] on each file. files and bytes are the totals of the
// folder over the whole manifest, so a cut page still shows the true totals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadGroup {
    pub name: String,
    // attrs["path"] without the group prefix.
    pub rel: String,
    pub files: u32,
    pub bytes: u64,
}

impl ThreadGroup {
    /// The wire JSON of the group. daak-ffi and daakd call this, so the 3
    /// builders cannot drift on the group keys.
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "rel": self.rel,
            "files": self.files,
            "bytes": self.bytes,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadPage {
    // Oldest first, so a screen can append.
    pub items: Vec<ThreadItem>,
    // Pass back as before to read the next older page. None at the end.
    pub older_cursor: Option<String>,
}

// Format: created_at, a colon, then the transfer id in hex.
pub fn encode_cursor(created_at: i64, id: &[u8; 16]) -> String {
    format!("{created_at}:{}", hex::encode(id))
}

// A malformed cursor is an error. It must never read as no cursor, because
// that would silently return the first page again.
pub fn parse_cursor(s: &str) -> Result<(i64, [u8; 16])> {
    let bad = || CoreError::Protocol(format!("bad thread cursor {s:?}"));
    let (at, id) = s.split_once(':').ok_or_else(bad)?;
    let at: i64 = at.parse().map_err(|_| bad())?;
    let id: [u8; 16] = hex::decode(id)
        .map_err(|_| bad())?
        .try_into()
        .map_err(|_| bad())?;
    Ok((at, id))
}

// The item state when no transfer_items row exists.
fn derive_state(outbound: bool, transfer_state: &str) -> &'static str {
    match (outbound, transfer_state) {
        (_, "done") => "done",
        (_, "failed") | (_, "canceled") => "failed",
        (true, _) => "pending",
        (false, _) => "receiving",
    }
}

pub fn list_thread(
    db: &Db,
    peer: &[u8; 16],
    limit: u32,
    before: Option<&str>,
) -> Result<ThreadPage> {
    // Parse the cursor first, so a bad cursor fails even when limit is 0.
    let after = before.map(parse_cursor).transpose()?;
    let limit = limit.min(THREAD_MAX_LIMIT);
    if limit == 0 {
        return Ok(ThreadPage {
            items: Vec::new(),
            older_cursor: None,
        });
    }
    let mut rows = db.list_peer_transfers_page(peer, after, limit + 1)?;
    let mut has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    // Expand rows into their wire items, newest first, and STOP at the byte
    // budget. The budget must bound the JSON the reader RECEIVES, not the raw
    // manifests: the JSON of a page is larger than its manifests (field names,
    // hex ids), so counting manifests let a page overrun the daemon frame.
    // Always keep 1 row, and do not expand a row past the budget.
    let mut groups: Vec<Vec<ThreadItem>> = Vec::with_capacity(rows.len());
    let mut used = 0usize;
    for t in &rows {
        let mut one = Vec::new();
        expand(db, t, &mut one)?;
        let mut cost = page_json_len(&one);
        if !groups.is_empty() && used + cost > THREAD_PAGE_BYTES {
            break;
        }
        // A page always keeps 1 row. A text item can hold the 4 MiB wire frame,
        // so that row alone can overrun the budget and the daemon frame. Cut
        // the text of the first row to fit the budget.
        if groups.is_empty() && cost > THREAD_PAGE_BYTES {
            trim_text_to_budget(&mut one);
            cost = page_json_len(&one);
        }
        used += cost;
        groups.push(one);
    }
    let keep = groups.len();
    if keep < rows.len() {
        rows.truncate(keep);
        has_more = true;
    }
    let older_cursor = match (has_more, rows.last()) {
        (true, Some(last)) => Some(encode_cursor(last.created_at, &last.transfer_id)),
        _ => None,
    };
    // Oldest first, so a screen can append. The query order is newest first.
    groups.reverse();
    let items: Vec<ThreadItem> = groups.into_iter().flatten().collect();
    Ok(ThreadPage {
        items,
        older_cursor,
    })
}
// The longest text that item_text returns, in raw bytes. A text item crossed the
// wire in one 4 MiB frame. The daemon wraps the answer in a JSON string, so the
// text is escaped twice. 3 MiB leaves room for that. A longer text is an error.
pub const ITEM_TEXT_MAX_BYTES: usize = 3 * 1024 * 1024;

// The whole text of one item. The thread page cuts a long text to its budget,
// and a copy of the cut text would lose data. This reads the same manifest
// blob as the page, so it needs no second decoder.
pub fn item_text(db: &Db, transfer_id: &[u8; 16], item_index: u32) -> Result<String> {
    let t = db
        .get_transfer(transfer_id)?
        .ok_or_else(|| CoreError::Protocol("no such transfer".into()))?;
    let m = Manifest::from_cbor(&t.manifest)?;
    let item = m
        .items
        .iter()
        .find(|i| i.index == item_index)
        .ok_or_else(|| CoreError::Protocol("no such item".into()))?;
    if !matches!(item.item_type, ItemType::Text) {
        return Err(CoreError::Protocol("the item is not a text".into()));
    }
    let text = item
        .text
        .as_deref()
        .ok_or_else(|| CoreError::Protocol("the text item has no text".into()))?;
    if text.len() > ITEM_TEXT_MAX_BYTES {
        return Err(CoreError::Protocol(
            "the text is too long to return in one piece".into(),
        ));
    }
    Ok(text.to_string())
}

// A single transfer whose manifest alone exceeds the frame still fails on the
// daemon path. The manifest has no size cap today, and this plan adds none.

/// The byte size of the wire JSON for a run of items, EXCLUDING the page
/// envelope. `list_thread` uses it to bound a page by the JSON the reader
/// receives, not by the manifest bytes.
///
/// This function must have the same item keys as two builders:
/// `thread_page_json` in daakd/src/lib.rs, and `thread_page_json` in
/// daak-ffi/src/lib.rs. All three must move together. The test
/// `page_json_len_counts_the_pinned_item_keys` here, and the daak-ffi test
/// `item_keys_match_the_pinned_list`, pin the key set to the shared fixture
/// packages/core/test/fixtures/thread-page-keys.json.
fn page_json_len(items: &[ThreadItem]) -> usize {
    let v: Vec<serde_json::Value> = items.iter().map(page_item_json).collect();
    serde_json::Value::Array(v).to_string().len()
}

/// One item as the wire JSON. The page cap counts this shape, so it must have
/// the same keys and the same null-for-None rule as the two page builders.
pub(crate) fn page_item_json(i: &ThreadItem) -> serde_json::Value {
    serde_json::json!({
        "transferId": hex::encode(i.transfer_id),
        "itemIndex": i.item_index,
        "direction": if i.outbound { "out" } else { "in" },
        "type": if i.is_text { "text" } else { "file" },
        "name": i.name,
        "size": i.size,
        "text": i.text,
        "state": i.state,
        "destPath": i.dest_path,
        "sourcePath": i.source_path,
        "at": i.at,
        "transferState": i.transfer_state,
        "error": i.error,
        "truncated": i.truncated,
        "textTruncated": i.text_truncated,
        "group": i.group.as_ref().map(ThreadGroup::to_json),
    })
}

/// Cut one row until its wire JSON fits the page budget. A page always keeps 1
/// row, and a row can overrun the budget on its own: a text item can hold the
/// 4 MiB wire frame, and a transfer can hold MAX_ITEMS = 65536 small items
/// (about 13 MiB of JSON).
///
/// First cut the text fields. Then, if the row still overruns, keep the first
/// items that fit and mark the row cut.
///
/// A raw byte becomes at least one JSON byte, because escaping never shrinks a
/// character. So dropping N raw bytes drops at least N JSON bytes, and one pass
/// brings the JSON under the budget.
fn trim_text_to_budget(items: &mut Vec<ThreadItem>) {
    if page_json_len(items) <= THREAD_PAGE_BYTES {
        return;
    }
    let mut excess = page_json_len(items).saturating_sub(THREAD_PAGE_BYTES);
    // Longest text first, so the fewest fields change.
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(items[i].text.as_deref().map_or(0, str::len)));
    for i in order {
        if excess == 0 {
            break;
        }
        let len = items[i].text.as_deref().map_or(0, str::len);
        if len == 0 {
            continue;
        }
        // Keep the head. A UTF-8 boundary stops the cut.
        let mut keep = len.saturating_sub(excess);
        let text = items[i].text.as_deref().expect("a text item");
        while keep > 0 && !text.is_char_boundary(keep) {
            keep -= 1;
        }
        if keep < len {
            items[i].text.as_mut().expect("a text item").truncate(keep);
            items[i].text_truncated = true;
            excess = excess.saturating_sub(len - keep);
        }
    }
    // A1: a row of many small items can still overrun the budget after the text
    // cut. Keep the first items that fit and mark the row cut. The array JSON is
    // the sum of the item lengths plus the commas and the brackets, so the drop
    // is counted in one pass.
    if page_json_len(items) > THREAD_PAGE_BYTES {
        let lens: Vec<usize> = items
            .iter()
            .map(|i| {
                serde_json::to_string(&page_item_json(i))
                    .expect("an item is JSON")
                    .len()
            })
            .collect();
        let mut running = lens.iter().sum::<usize>() + items.len() + 1;
        let mut keep = items.len();
        while keep > 1 && running > THREAD_PAGE_BYTES {
            keep -= 1;
            running -= lens[keep] + 1;
        }
        if keep < items.len() {
            items.truncate(keep);
            for i in items.iter_mut() {
                i.truncated = true;
            }
        }
    }
}

fn expand(db: &Db, t: &TransferRow, out: &mut Vec<ThreadItem>) -> Result<()> {
    let outbound = t.direction == "out";
    let overlay: Vec<ItemRow> = db.list_items(&t.transfer_id)?;
    // One read for each transfer. Only a sent transfer has source rows.
    let sources: HashMap<u32, String> = if outbound {
        db.outbound_sources(&t.transfer_id)?.into_iter().collect()
    } else {
        HashMap::new()
    };
    let find = |idx: u32| overlay.iter().find(|r| r.item_index == idx);
    let make = |index: u32,
                is_text: bool,
                name: Option<String>,
                size: Option<u64>,
                text: Option<String>,
                group: Option<ThreadGroup>| {
        let row = find(index);
        ThreadItem {
            transfer_id: t.transfer_id,
            item_index: index,
            outbound,
            is_text,
            name,
            size,
            text,
            state: row
                .map(|r| r.state.clone())
                .unwrap_or_else(|| derive_state(outbound, &t.state).to_string()),
            dest_path: row.and_then(|r| r.dest_path.clone()),
            source_path: sources.get(&index).cloned(),
            at: t.created_at,
            transfer_state: t.state.clone(),
            error: t.error.clone(),
            truncated: false,
            text_truncated: false,
            group,
        }
    };
    match Manifest::from_cbor(&t.manifest) {
        Ok(m) => {
            // One pass for the totals of each folder, then one pass for the
            // items. Never count again for each item.
            let attr = |i: &crate::manifest::Item, key: &str| {
                i.attrs
                    .get(key)
                    .and_then(|v| v.as_text())
                    .map(str::to_string)
            };
            let mut totals: HashMap<String, (u32, u64)> = HashMap::new();
            for i in &m.items {
                if let (Some(g), Some(_)) = (attr(i, "group"), attr(i, "path")) {
                    let e = totals.entry(g).or_insert((0, 0));
                    e.0 = e.0.saturating_add(1);
                    e.1 = e.1.saturating_add(i.size.unwrap_or(0));
                }
            }
            out.reserve(m.items.len());
            for i in &m.items {
                let is_text = matches!(i.item_type, ItemType::Text);
                let group = match (attr(i, "group"), attr(i, "path")) {
                    (Some(name), Some(path)) => {
                        let rel = path
                            .strip_prefix(name.as_str())
                            .and_then(|r| r.strip_prefix('/'))
                            .unwrap_or(&path)
                            .to_string();
                        let (files, bytes) = totals.get(&name).copied().unwrap_or((0, 0));
                        Some(ThreadGroup {
                            name,
                            rel,
                            files,
                            bytes,
                        })
                    }
                    _ => None,
                };
                out.push(make(
                    i.index,
                    is_text,
                    i.name.clone(),
                    i.size,
                    i.text.clone(),
                    group,
                ));
            }
        }
        // A manifest that does not parse must not fail the whole page. The
        // item rows, if any, still say what exists. The text body is lost.
        Err(_) => {
            for r in &overlay {
                out.push(make(
                    r.item_index,
                    r.item_type == "text",
                    r.name.clone(),
                    r.size,
                    None,
                    None,
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{DeviceRef, Item, ItemType, Manifest, PayloadKind};
    use crate::store::transfers::{ItemRow, TransferRow};

    fn manifest(items: Vec<Item>) -> Manifest {
        Manifest::new(
            PayloadKind::Text,
            DeviceRef {
                device_id: [0u8; 16],
                name: "x".into(),
            },
            items,
        )
    }

    fn file(index: u32, name: &str, size: u64) -> Item {
        Item {
            index,
            item_type: ItemType::Document,
            name: Some(name.into()),
            size: Some(size),
            ..Default::default()
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn put(db: &Db, id: u8, peer: u8, dir: &str, state: &str, at: i64, manifest: Vec<u8>, n: u32) {
        db.upsert_transfer(&TransferRow {
            transfer_id: [id; 16],
            payload_id: [id; 16],
            peer_device_id: [peer; 16],
            direction: dir.into(),
            kind: "media".into(),
            state: state.into(),
            bytes_total: 0,
            bytes_done: 0,
            item_count: n,
            created_at: at,
            updated_at: at,
            manifest,
            error: None,
        })
        .unwrap();
    }

    fn db() -> Db {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db
    }

    // The daemon frame limit: IPC_MAX_FRAME in crates/daak-ipc (4 MiB).
    // daak-core does not depend on daak-ipc, so this test repeats the literal.
    const DAEMON_FRAME_BYTES: usize = 4 * 1024 * 1024;

    // The exact wire JSON daakd/ffi build for a page (thread_page_json): the
    // envelope around the shared item JSON the production cap measures.
    fn whole_page_json_len(page: &ThreadPage) -> usize {
        let v = serde_json::json!({
            "items": page.items.iter().map(page_item_json).collect::<Vec<_>>(),
            "olderCursor": page.older_cursor,
        });
        v.to_string().len()
    }

    fn pinned_item_keys() -> Vec<String> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/core/test/fixtures/thread-page-keys.json");
        let raw = std::fs::read_to_string(path).expect("shared key fixture must exist");
        let v: serde_json::Value = serde_json::from_str(&raw).expect("fixture is JSON");
        v["itemKeys"]
            .as_array()
            .expect("itemKeys is an array")
            .iter()
            .map(|k| k.as_str().expect("a key is a string").to_string())
            .collect()
    }

    // The page cap counts the wire JSON of one item. The daakd and daak-ffi
    // page builders must produce the same item keys. The shared fixture pins
    // all three.
    #[test]
    fn page_json_len_counts_the_pinned_item_keys() {
        let item = ThreadItem {
            transfer_id: [0xab; 16],
            item_index: 2,
            outbound: true,
            is_text: true,
            name: None,
            size: None,
            text: Some("hi".into()),
            state: "done".into(),
            dest_path: None,
            source_path: None,
            at: 123,
            transfer_state: "done".into(),
            error: None,
            truncated: false,
            text_truncated: false,
            group: None,
        };
        let one = page_item_json(&item);
        let mut keys: Vec<String> = one
            .as_object()
            .expect("an item is an object")
            .keys()
            .cloned()
            .collect();
        keys.sort();
        let mut want = pinned_item_keys();
        want.sort();
        assert_eq!(
            keys, want,
            "page_json_len drifted from the pinned item keys"
        );
        // The cap counts exactly this shape.
        assert_eq!(
            page_json_len(std::slice::from_ref(&item)),
            serde_json::Value::Array(vec![one]).to_string().len(),
        );
    }

    fn folder_file(index: u32, group: &str, rel: &str, size: u64) -> Item {
        let mut it = file(index, rel.rsplit('/').next().unwrap(), size);
        it.attrs.insert(
            "group".into(),
            ciborium::value::Value::Text(group.to_string()),
        );
        it.attrs.insert(
            "path".into(),
            ciborium::value::Value::Text(format!("{group}/{rel}")),
        );
        it
    }

    #[test]
    fn expand_fills_group_from_the_manifest() {
        let db = db();
        let mut old = file(3, "old.bin", 5);
        old.attrs.insert(
            "path".into(),
            ciborium::value::Value::Text("x/old.bin".into()),
        );
        let m = manifest(vec![
            file(0, "loose.bin", 1),
            folder_file(1, "album", "sub/mid.bin", 10),
            folder_file(2, "album", "top.bin", 20),
            old,
        ]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 4);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 4);
        assert_eq!(page.items[0].group, None);
        let g = page.items[1].group.as_ref().expect("a folder item");
        assert_eq!(g.name, "album");
        assert_eq!(g.rel, "sub/mid.bin");
        assert_eq!((g.files, g.bytes), (2, 30));
        let g = page.items[2].group.as_ref().expect("a folder item");
        assert_eq!(g.rel, "top.bin");
        assert_eq!((g.files, g.bytes), (2, 30));
        // An old sender wrote a path but no group.
        assert_eq!(page.items[3].group, None);
    }

    #[test]
    fn group_totals_count_the_whole_manifest_when_the_page_is_cut() {
        let db = db();
        let long = "n".repeat(120);
        let items: Vec<Item> = (0..4000u32)
            .map(|i| folder_file(i, "album", &format!("{long}{i}.bin"), 2))
            .collect();
        let m = manifest(items);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 4000);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(page.items.len() < 4000, "the budget must cut the list");
        assert!(page.items.iter().all(|i| i.truncated));
        for i in &page.items {
            let g = i.group.as_ref().expect("a folder item");
            assert_eq!((g.files, g.bytes), (4000, 8000));
        }
    }

    // A fixed time limit fails on a busy host. So this test compares 2 sizes
    // on the same host. The large run has 16 times more items. A linear
    // expand takes about 16 times longer. A quadratic expand takes about 256
    // times longer. Load slows both runs, so the ratio stays stable. Each
    // size uses the best of 3 runs, to ignore one noisy run.
    #[test]
    fn expand_is_linear_in_the_item_count() {
        let db = db();
        let best = |id: u8, n: u32| {
            let items: Vec<Item> = (0..n)
                .map(|i| folder_file(i, "album", &format!("f{i}.bin"), 1))
                .collect();
            let m = manifest(items);
            put(&db, id, 3, "out", "done", 10, m.to_cbor().unwrap(), n);
            let t = db.get_transfer(&[id; 16]).unwrap().unwrap();
            let mut best = std::time::Duration::MAX;
            for _ in 0..3 {
                let start = std::time::Instant::now();
                let mut out = Vec::new();
                expand(&db, &t, &mut out).unwrap();
                best = best.min(start.elapsed());
                assert_eq!(out.len(), n as usize);
                assert_eq!(out[n as usize - 1].group.as_ref().unwrap().files, n);
            }
            best
        };
        let small = best(1, 4096);
        let large = best(2, 65536);
        assert!(
            large < small * 40,
            "expand is not linear: 4096 items took {small:?}, 65536 items took {large:?}"
        );
        assert!(large < std::time::Duration::from_secs(30));
    }

    #[test]
    fn empty_peer_returns_an_empty_page() {
        let page = list_thread(&db(), &[3u8; 16], 50, None).unwrap();
        assert!(page.items.is_empty());
        assert_eq!(page.older_cursor, None);
    }

    #[test]
    fn outbound_text_and_file_come_from_the_manifest() {
        let db = db();
        let m = manifest(vec![
            Item::text(0, "h\u{e9}llo \u{1f30d}"),
            file(1, "a.pdf", 10),
        ]);
        put(&db, 1, 3, "out", "queued", 100, m.to_cbor().unwrap(), 2);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 2);
        let t = &page.items[0];
        assert!(t.outbound && t.is_text);
        assert_eq!(t.text.as_deref(), Some("h\u{e9}llo \u{1f30d}"));
        assert_eq!(t.name, None);
        assert_eq!(t.state, "pending");
        assert_eq!(t.transfer_state, "queued");
        let f = &page.items[1];
        assert!(!f.is_text);
        assert_eq!(f.name.as_deref(), Some("a.pdf"));
        assert_eq!(f.size, Some(10));
        assert_eq!(f.text, None);
    }

    #[test]
    fn an_item_row_overrides_the_derived_state_and_dest_path() {
        let db = db();
        let m = manifest(vec![file(0, "a.jpg", 5)]);
        put(&db, 2, 3, "in", "failed", 100, m.to_cbor().unwrap(), 1);
        db.upsert_item(&ItemRow {
            transfer_id: [2u8; 16],
            item_index: 0,
            item_type: "image".into(),
            name: Some("a.jpg".into()),
            mime: None,
            size: Some(5),
            hash: None,
            dest_path: Some("/tmp/a.jpg".into()),
            state: "quarantined".into(),
        })
        .unwrap();
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items[0].state, "quarantined");
        assert_eq!(page.items[0].dest_path.as_deref(), Some("/tmp/a.jpg"));
        assert!(!page.items[0].outbound);
    }

    #[test]
    fn an_outbound_file_item_reports_its_source_as_source_path_and_dest_path_stays_none() {
        let db = db();
        let m = manifest(vec![Item::text(0, "n"), file(1, "a.jpg", 5)]);
        put(&db, 2, 3, "out", "done", 100, m.to_cbor().unwrap(), 2);
        db.put_outbound_source(&[2u8; 16], 1, "/pick/a.jpg")
            .unwrap();
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items[0].source_path, None);
        assert_eq!(page.items[1].source_path.as_deref(), Some("/pick/a.jpg"));
        assert_eq!(page.items[1].dest_path, None);
        let j = page_item_json(&page.items[1]);
        assert_eq!(j["sourcePath"], "/pick/a.jpg");
        assert!(j["destPath"].is_null());
    }

    #[test]
    fn an_inbound_item_has_no_source_path() {
        let db = db();
        let m = manifest(vec![file(0, "a.jpg", 5)]);
        put(&db, 2, 3, "in", "done", 100, m.to_cbor().unwrap(), 1);
        // A stray row must not show on an inbound item.
        db.put_outbound_source(&[2u8; 16], 0, "/pick/a.jpg")
            .unwrap();
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items[0].source_path, None);
        assert!(page_item_json(&page.items[0])["sourcePath"].is_null());
    }

    #[test]
    fn derived_state_follows_the_transfer_state() {
        assert_eq!(derive_state(true, "done"), "done");
        assert_eq!(derive_state(true, "canceled"), "failed");
        assert_eq!(derive_state(true, "failed"), "failed");
        assert_eq!(derive_state(true, "queued"), "pending");
        assert_eq!(derive_state(false, "active"), "receiving");
    }

    #[test]
    fn pages_are_oldest_first_and_join_without_overlap() {
        let db = db();
        for (id, at) in [(1u8, 10i64), (2, 20), (3, 20), (4, 30)] {
            let m = manifest(vec![Item::text(0, format!("t{id}"))]);
            put(&db, id, 3, "out", "done", at, m.to_cbor().unwrap(), 1);
        }
        let first = list_thread(&db, &[3u8; 16], 2, None).unwrap();
        let texts: Vec<_> = first
            .items
            .iter()
            .map(|i| i.text.clone().unwrap())
            .collect();
        assert_eq!(texts, vec!["t2", "t4"]);
        let cursor = first.older_cursor.expect("more pages remain");
        let second = list_thread(&db, &[3u8; 16], 2, Some(&cursor)).unwrap();
        let texts: Vec<_> = second
            .items
            .iter()
            .map(|i| i.text.clone().unwrap())
            .collect();
        assert_eq!(texts, vec!["t1", "t3"]);
        assert_eq!(second.older_cursor, None);
    }

    #[test]
    fn a_malformed_cursor_is_an_error_not_the_first_page() {
        for bad in ["", "abc", "1:zz", "x:00", "1:00"] {
            assert!(
                list_thread(&db(), &[3u8; 16], 5, Some(bad)).is_err(),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn a_corrupt_manifest_does_not_fail_the_query() {
        let db = db();
        put(&db, 1, 3, "in", "done", 10, vec![1, 2, 3], 1);
        assert!(list_thread(&db, &[3u8; 16], 5, None)
            .unwrap()
            .items
            .is_empty());
        db.upsert_item(&ItemRow {
            transfer_id: [1u8; 16],
            item_index: 0,
            item_type: "text".into(),
            name: None,
            mime: None,
            size: None,
            hash: None,
            dest_path: None,
            state: "done".into(),
        })
        .unwrap();
        let page = list_thread(&db, &[3u8; 16], 5, None).unwrap();
        assert_eq!(page.items.len(), 1);
        assert!(page.items[0].is_text);
        assert_eq!(page.items[0].text, None);
    }

    #[test]
    fn limit_zero_is_empty_and_a_huge_limit_is_clamped() {
        let db = db();
        let m = manifest(vec![Item::text(0, "a")]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 1);
        assert!(list_thread(&db, &[3u8; 16], 0, None)
            .unwrap()
            .items
            .is_empty());
        assert_eq!(
            list_thread(&db, &[3u8; 16], u32::MAX, None)
                .unwrap()
                .items
                .len(),
            1
        );
    }

    #[test]
    fn a_page_stops_at_the_byte_budget_and_still_returns_one_transfer() {
        let db = db();
        let body = "x".repeat(1024 * 1024);
        for id in 1u8..=4 {
            let m = manifest(vec![Item::text(0, body.clone())]);
            put(
                &db,
                id,
                3,
                "out",
                "done",
                id as i64,
                m.to_cbor().unwrap(),
                1,
            );
        }
        let first = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(!first.items.is_empty() && first.items.len() < 4);
        // A 1 MiB body fills the JSON budget fast, so one page holds few rows.
        // Walk each page to the end. All 4 transfers appear once.
        let mut seen: Vec<[u8; 16]> = first.items.iter().map(|i| i.transfer_id).collect();
        let mut cursor = first.older_cursor.clone();
        while let Some(c) = cursor {
            let page = list_thread(&db, &[3u8; 16], 50, Some(&c)).unwrap();
            assert!(!page.items.is_empty());
            for i in &page.items {
                assert!(!seen.contains(&i.transfer_id));
                seen.push(i.transfer_id);
            }
            cursor = page.older_cursor.clone();
        }
        assert_eq!(seen.len(), 4);
    }

    // 3.6: the cap must bound the JSON that crosses the wire, not the raw
    // manifest. Two 1 MiB text bodies have manifests under the cap but a page
    // JSON over it, because the JSON of a page is larger than its manifests.
    #[test]
    fn the_page_cap_bounds_the_wire_json_not_the_manifests() {
        let db = db();
        // Many small items. Each item costs ~200 JSON bytes (4*32 hex id + the
        // field names) but only ~66 CBOR bytes (16 raw id + short keys), so the
        // page JSON is ~3x the manifest bytes. The manifests of 3 rows fit the
        // cap while their JSON does not -- exactly what the manifest accounting
        // got wrong.
        let items_per_row = 4_000u32;
        let row_items = |n: u32| {
            let mut v: Vec<Item> = Vec::new();
            for i in 0..n {
                let mut it = Item::text(i, format!("m{i}"));
                it.size = Some(0);
                v.push(it);
            }
            v
        };
        for id in 1u8..=3 {
            let m = manifest(row_items(items_per_row));
            put(
                &db,
                id,
                3,
                "out",
                "done",
                id as i64,
                m.to_cbor().unwrap(),
                1,
            );
        }
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(!page.items.is_empty(), "a page always holds one transfer");
        assert!(
            whole_page_json_len(&page) <= THREAD_PAGE_BYTES,
            "the page JSON size {} must stay under the cap {THREAD_PAGE_BYTES}",
            whole_page_json_len(&page)
        );
    }

    // 3.6: small pages are unaffected. Several small transfers still fit two or
    // more to a page, so the cap does not cut every page to one row.
    #[test]
    fn a_page_of_small_transfers_keeps_more_than_one_row() {
        let db = db();
        for id in 1u8..=4 {
            let m = manifest(vec![Item::text(0, format!("t{id}"))]);
            put(
                &db,
                id,
                3,
                "out",
                "done",
                id as i64,
                m.to_cbor().unwrap(),
                1,
            );
        }
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 4);
        assert!(whole_page_json_len(&page) <= THREAD_PAGE_BYTES);
    }

    // A page of text full of quotes and backslashes doubles when JSON escapes
    // it. The cap measures the escaped JSON, so the page stays under the frame.
    #[test]
    fn a_page_of_escaped_text_stays_below_the_daemon_frame() {
        let db = db();
        // 2 MiB of a quote and a backslash becomes 4 MiB when JSON escapes it.
        // One row alone escapes past the 4 MiB frame without the text cut.
        let body = "\"\\".repeat(1024 * 1024);
        for id in 1u8..=3 {
            let m = manifest(vec![Item::text(0, body.clone())]);
            put(
                &db,
                id,
                3,
                "out",
                "done",
                id as i64,
                m.to_cbor().unwrap(),
                1,
            );
        }
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(!page.items.is_empty());
        let measured = whole_page_json_len(&page);
        assert!(
            measured <= DAEMON_FRAME_BYTES,
            "escaped page JSON {measured} must stay under the daemon frame {DAEMON_FRAME_BYTES}"
        );
    }

    // A text item can hold the 4 MiB wire frame, so one row alone can overrun
    // the budget. The page always keeps 1 row, so its text is cut to fit.
    #[test]
    fn a_single_huge_text_row_is_truncated_to_the_budget() {
        let db = db();
        let body = "y".repeat(3 * 1024 * 1024);
        let m = manifest(vec![Item::text(0, body.clone())]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 1);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 1);
        let kept = page.items[0].text.as_deref().expect("a text item");
        assert!(kept.len() < body.len(), "the text must be truncated");
        assert!(
            page_json_len(&page.items) <= THREAD_PAGE_BYTES,
            "the kept row must fit the budget"
        );
    }

    // P7: the whole text of one item, past the page budget.
    #[test]
    fn item_text_returns_the_whole_text_past_the_page_budget() {
        let db = db();
        let body = "é".repeat(1_500_000); // 3 MB of UTF-8, over the 1 MiB budget
        let m = manifest(vec![Item::text(0, body.clone())]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 1);
        // The page cuts it ...
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(page.items[0].text_truncated);
        // ... and item_text does not.
        assert_eq!(item_text(&db, &[1u8; 16], 0).unwrap(), body);
    }

    #[test]
    fn item_text_refuses_a_file_a_bad_index_an_unknown_transfer_and_a_text_over_the_limit() {
        let db = db();
        let m = manifest(vec![file(0, "a.pdf", 10), Item::text(1, "note")]);
        put(&db, 1, 3, "in", "done", 10, m.to_cbor().unwrap(), 2);
        assert!(item_text(&db, &[1u8; 16], 0).is_err(), "a file item");
        assert!(item_text(&db, &[1u8; 16], 9).is_err(), "no such index");
        assert!(item_text(&db, &[2u8; 16], 1).is_err(), "no such transfer");
        assert_eq!(item_text(&db, &[1u8; 16], 1).unwrap(), "note");

        let big = manifest(vec![Item::text(0, "y".repeat(ITEM_TEXT_MAX_BYTES + 1))]);
        put(&db, 5, 3, "out", "done", 11, big.to_cbor().unwrap(), 1);
        assert!(item_text(&db, &[5u8; 16], 0).is_err(), "over the limit");
        let edge = manifest(vec![Item::text(0, "y".repeat(ITEM_TEXT_MAX_BYTES))]);
        put(&db, 6, 3, "out", "done", 12, edge.to_cbor().unwrap(), 1);
        assert_eq!(
            item_text(&db, &[6u8; 16], 0).unwrap().len(),
            ITEM_TEXT_MAX_BYTES
        );
    }

    #[test]
    fn the_thread_survives_a_revoke_and_a_new_pairing() {
        use crate::store::pairings::Pairing;
        let db = db();
        let m = manifest(vec![Item::text(0, "kept")]);
        put(&db, 1, 3, "out", "queued", 10, m.to_cbor().unwrap(), 1);
        let pairing = Pairing {
            peer_device_id: [3u8; 16],
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [1u8; 32],
            static_dh_pub: [2u8; 32],
            label: None,
        };
        db.upsert_pairing(&pairing).unwrap();
        db.revoke_pairing(&[3u8; 16]).unwrap();
        db.delete_outbox_for_peer(&[3u8; 16]).unwrap();
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].text.as_deref(), Some("kept"));
        assert_eq!(page.items[0].transfer_state, "queued");
        db.upsert_pairing(&pairing).unwrap();
        assert_eq!(
            list_thread(&db, &[3u8; 16], 50, None).unwrap().items.len(),
            1
        );
    }

    #[test]
    fn a_text_body_under_the_page_budget_round_trips() {
        let db = db();
        let body = "x".repeat(600 * 1024); // 600 KiB of text
        let m = manifest(vec![Item::text(0, body.clone())]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 1);
        let page = list_thread(&db, &[3u8; 16], 5, None).unwrap();
        assert_eq!(page.items[0].text.as_deref(), Some(body.as_str()));
        assert!(!page.items[0].text_truncated);
    }

    // A1: a transfer can hold MAX_ITEMS = 65536 small items (receiver.rs),
    // about 13 MiB of JSON. A page always keeps 1 row, so the row alone would
    // overrun the 4 MiB daemon frame. The item cap keeps the first items that
    // fit the 1 MiB budget and marks every kept item cut.
    #[test]
    fn a_many_item_row_is_capped_and_marked_cut() {
        let db = db();
        let items: Vec<Item> = (0..65536u32)
            .map(|i| {
                let mut it = Item::text(i, format!("m{i}"));
                it.size = Some(0);
                it
            })
            .collect();
        let m = manifest(items);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 65536);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert!(!page.items.is_empty(), "a page always keeps the transfer");
        assert!(page.items.len() < 65536, "the row must be cut");
        assert!(
            page.items.iter().all(|i| i.truncated),
            "every kept item must mark the row cut"
        );
        assert!(
            page_json_len(&page.items) <= THREAD_PAGE_BYTES,
            "the kept row must fit the budget"
        );
        let measured = whole_page_json_len(&page);
        assert!(
            measured <= DAEMON_FRAME_BYTES,
            "page JSON {measured} must stay under the daemon frame {DAEMON_FRAME_BYTES}"
        );
    }

    // A2: a cut text sets text_truncated on the item, so the UI can show the
    // cut. A single cut item is not an item-list cut.
    #[test]
    fn a_cut_text_marks_the_item() {
        let db = db();
        let body = "y".repeat(3 * 1024 * 1024);
        let m = manifest(vec![Item::text(0, body)]);
        put(&db, 1, 3, "out", "done", 10, m.to_cbor().unwrap(), 1);
        let page = list_thread(&db, &[3u8; 16], 50, None).unwrap();
        assert_eq!(page.items.len(), 1);
        assert!(
            page.items[0].text_truncated,
            "a cut text must set text_truncated"
        );
        assert!(!page.items[0].truncated, "1 item is not an item-list cut");
    }
}
