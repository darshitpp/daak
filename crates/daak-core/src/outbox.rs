use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;

use crate::error::Result;
use crate::manifest::Manifest;
use crate::staging::Staging;
use crate::store::outbox::OutboxRow;
use crate::store::Db;

pub use crate::store::outbox::backoff_delay_with;

/// The error text of a full disk while staging. The batch driver reads it and
/// pauses the plan as NO_SPACE, so the user can free space and tap Retry.
pub const STAGE_NO_SPACE: &str = "NO_SPACE: the staged copy does not fit";

/// A full disk becomes one stable text. The other errors stay as they are.
fn stage_error(e: crate::CoreError) -> crate::CoreError {
    match &e {
        crate::CoreError::Io(io)
            if matches!(
                io.kind(),
                std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
            ) =>
        {
            crate::CoreError::Transfer(STAGE_NO_SPACE.into())
        }
        _ => e,
    }
}

pub fn enqueue(
    db: &Db,
    staging: &Staging,
    peer: &[u8; 16],
    manifest: &Manifest,
    files: &[PathBuf],
) -> Result<[u8; 16]> {
    // Stage every binary item so the source can be deleted safely. `files` is
    // indexed by ITEM index, not by position among the binary items (the sender
    // and the CLI both look it up with `item.index as usize`).
    for item in manifest.binary_items() {
        if let Some(src) = files.get(item.index as usize) {
            // Staging keys the file on its item index, not on a name. Two
            // names can collide on a case-insensitive file system.
            if let Err(e) = staging.stage(&manifest.payload_id, src, item.index) {
                // The items before this one are staged. Nothing refers to them
                // after the error, so remove them now and not at the next start.
                if let Err(c) = staging.cleanup(&manifest.payload_id) {
                    tracing::warn!("staging cleanup failed: {}", crate::diag::log_err(&c));
                }
                return Err(stage_error(e));
            }
        }
    }
    // R-T10-11: the row id IS the payload id. Every other transfer id in the
    // codebase is manifest.payload_id (send_secure_with returns it,
    // record_inbox stores it as transfers.transfer_id), so a random primary key
    // made cancel/retry unreachable -- no caller ever holds it. One payload is
    // enqueued for exactly one peer and Manifest::new mints a fresh random
    // payload_id per share, so the primary key stays unique.
    let id = manifest.payload_id;
    let now = crate::manifest::now_ms() as i64 / 1000;
    // B2: only MATERIALISED items have bytes. A Text/Folder/Custom item is never
    // staged, never sent and never written, so counting its size claims bytes
    // that do not exist -- a share reads 100% done with nothing on disk. Gate
    // on is_binary(), not on size being None: a peer may put any size on any
    // item, and the receiver trusts it.
    let total_bytes: u64 = manifest.binary_items().filter_map(|i| i.size).sum();
    // Encoded once and reused by BOTH inserts below: they store the identical
    // bytes, and a second to_cbor() is a second chance for the two rows to
    // disagree.
    let manifest_cbor = manifest.to_cbor()?;
    let row = OutboxRow {
        id,
        payload_id: manifest.payload_id,
        peer_device_id: *peer,
        manifest: manifest_cbor.clone(),
        total_bytes,
        attempts: 0,
        next_attempt_at: now,
        state: "pending".into(),
        created_at: now,
        updated_at: now,
        first_dial_at: None,
    };
    // F4: the outbox table alone is not enough. A queued send is the one
    // transfer the user has NOT seen complete, so it is exactly the row the UI
    // lists and cancels; without it listTransfers cannot show a queued share and
    // cancel_with's set_transfer_state("canceled") updates zero rows, leaving
    // nothing that records the cancellation. The ON CONFLICT branch IS what
    // runs for a payload already present (it rewrites state/bytes_done/
    // updated_at); the reason that is safe is that Manifest::new mints a FRESH
    // random payload_id per share, so a queued outbound row never collides
    // with an inbound one in the first place.
    let transfer = crate::store::transfers::TransferRow {
        transfer_id: id,
        payload_id: manifest.payload_id,
        peer_device_id: *peer,
        direction: "out".into(),
        // The same lowercase-debug spelling transfer/receiver.rs uses.
        kind: format!("{:?}", manifest.kind).to_lowercase(),
        // spec 4.2's transfers.state enum; the outbox row above keeps its own
        // "pending" vocabulary, and "queued" is NOT a transfers state.
        state: "queued".into(),
        bytes_total: total_bytes,
        bytes_done: 0,
        item_count: manifest.items.len() as u32,
        created_at: now,
        updated_at: now,
        manifest: manifest_cbor,
        error: None,
    };
    // One transaction: a durable outbox row with no `transfers` row is a share
    // the UI cannot list and cancel cannot relabel.
    // The source rows join the same transaction. `files` can be shorter than
    // the item list, so only the given paths are recorded.
    let sources: Vec<(u32, String)> = manifest
        .binary_items()
        .filter_map(|i| {
            files
                .get(i.index as usize)
                .map(|p| (i.index, p.to_string_lossy().into_owned()))
        })
        .collect();
    db.enqueue_outbox_with_transfer(&row, &transfer, &sources)?;
    Ok(id)
}

/// Why the outbox drain ran. A peer coming online drains only that peer's
/// rows; a timer, a manual retry and a platform wake drain every due row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainTrigger {
    PeerOnline([u8; 16]),
    Timer,
    ManualRetry,
    PlatformWake,
}

/// How often the drain polls. Battery-saver mode slows the poll without
/// touching the stored value. It does not change the retry wait.
#[derive(Debug, Clone, Copy)]
pub struct DrainPolicy {
    pub poll_interval: Duration,
    pub jitter_secs: u64,
    pub battery_saver: bool,
}

impl Default for DrainPolicy {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(1),
            jitter_secs: 5,
            battery_saver: false,
        }
    }
}

impl DrainPolicy {
    /// The poll interval the loop actually uses. Battery-saver mode polls four
    /// times slower.
    pub fn effective_poll_interval(&self) -> Duration {
        if self.battery_saver {
            self.poll_interval.saturating_mul(4)
        } else {
            self.poll_interval
        }
    }
}

pub struct OutboxWorker {
    tx: mpsc::Sender<DrainTrigger>,
    task: tokio::task::JoinHandle<()>,
    policy: DrainPolicy,
}

impl OutboxWorker {
    /// Default-policy shim, kept so every existing call site compiles unchanged.
    pub fn spawn(db: Arc<Db>, drain: impl Fn(OutboxRow) + Send + 'static) -> Self {
        Self::spawn_with_policy(db, DrainPolicy::default(), move |row, _| drain(row))
    }

    /// The drain gets a weak handle to the worker channel with each row. The
    /// drain wakes the worker when the row ends in `done`, so the next due row
    /// starts at once and not at the next poll. The handle is weak, so a drain
    /// task does not keep the worker alive after the engine drops it.
    pub fn spawn_with_policy(
        db: Arc<Db>,
        policy: DrainPolicy,
        drain: impl Fn(OutboxRow, mpsc::WeakSender<DrainTrigger>) + Send + 'static,
    ) -> Self {
        let (tx, mut rx) = mpsc::channel::<DrainTrigger>(64);
        let waker = tx.downgrade();
        let poll = policy.effective_poll_interval();
        let task = tokio::spawn(async move {
            let mut tick = tokio::time::interval(poll);
            // After a long app freeze, skip the missed ticks. Do not run one
            // due_outbox query for each missed tick.
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // consume the immediate first tick so a drain is notify-driven, not poll-driven
            tick.tick().await;
            loop {
                let trigger = tokio::select! {
                    got = rx.recv() => match got {
                        Some(t) => t,
                        // Every sender dropped (engine gone): stop, otherwise this
                        // task ticks forever holding the last Arc<Db>.
                        None => return,
                    },
                    _ = tick.tick() => DrainTrigger::Timer,
                };
                let now = crate::manifest::now_ms() as i64 / 1000;
                let due = match trigger {
                    DrainTrigger::PeerOnline(peer) => db.due_outbox_for_peer(&peer, now),
                    _ => db.due_outbox(now),
                };
                if let Ok(due) = due {
                    for row in due {
                        // Only the caller that won the pending->sending claim drains
                        // it, so two concurrent workers cannot deliver a row twice.
                        // The claim does not start the delivery clock. The drain
                        // starts it when the row gets the session.
                        if db.mark_outbox_sending_at(&row.id, now).unwrap_or(false) {
                            drain(row, waker.clone());
                        }
                    }
                }
            }
        });
        Self { tx, task, policy }
    }

    /// Wake the drain without blocking. A full channel drops the wake: the
    /// timer arm drains the row before long.
    pub fn wake(&self, trigger: DrainTrigger) {
        let _ = self.tx.try_send(trigger);
    }

    pub fn notify_peer_online(&self, peer: [u8; 16]) {
        self.wake(DrainTrigger::PeerOnline(peer));
    }

    pub fn policy(&self) -> DrainPolicy {
        self.policy
    }

    /// Stop the worker. Takes &self, NOT self: the Engine holds the worker in
    /// an Arc (the per-row drain closures need it) and reaches shutdown through
    /// &self, so consuming it here would make the one call site impossible.
    /// Abort is enough for the TICKER. The per-row drain tasks it spawned are
    /// detached (see engine.rs), so abort does not reach them: an in-flight
    /// send can still finish and settle its row after shutdown. Harmless --
    /// every settle is guarded on a state transition, and the Arc<Db> frees
    /// when the last drain returns -- but the comment must not claim the
    /// shutdown is total, because it is not.
    pub fn shutdown(&self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // F4: enqueue writes ONLY the outbox table, so a queued OUTBOUND share had
    // no `transfers` row at all. Two things were invisible because of it:
    // listTransfers could not show a queued send, and cancel_with's
    // set_transfer_state(&id, "canceled") updated zero rows -- so cancelling a
    // queued share left nothing behind to show it was cancelled. enqueue is the
    // one place every queued send passes through, so the row belongs here.
    #[test]
    fn a_queued_outbound_send_is_a_visible_transfers_row() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());

        let manifest = crate::manifest::Manifest::text("queued");
        let id = enqueue(&db, &staging, &[9u8; 16], &manifest, &[]).unwrap();

        let rows = db.list_transfers(None, None).unwrap();
        let row = rows
            .iter()
            .find(|r| r.transfer_id == id)
            .expect("a queued outbound send must be visible via list_transfers");
        assert_eq!(row.direction, "out");
        // spec 4.2's transfers.state enum, NOT the outbox's "pending".
        assert_eq!(row.state, "queued");
        assert_eq!(row.payload_id, manifest.payload_id);
        assert_eq!(row.peer_device_id, [9u8; 16]);
        assert_eq!(row.item_count as usize, manifest.items.len());
        assert_eq!(row.bytes_done, 0);
        // The same lowercase-debug spelling transfer/receiver.rs uses.
        assert_eq!(row.kind, format!("{:?}", manifest.kind).to_lowercase());
        assert_eq!(
            row.bytes_total,
            manifest.binary_items().filter_map(|i| i.size).sum::<u64>()
        );
        assert!(row.error.is_none());

        // The filter path the UI actually uses must find it too.
        let by_peer = db.list_transfers(None, Some(&[9u8; 16])).unwrap();
        assert!(by_peer.iter().any(|r| r.transfer_id == id));
    }

    // The other half of F4: cancel's set_transfer_state had nothing to update.
    #[test]
    fn cancelling_a_queued_send_marks_the_transfers_row_canceled() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());

        let manifest = crate::manifest::Manifest::text("queued");
        let id = enqueue(&db, &staging, &[9u8; 16], &manifest, &[]).unwrap();

        crate::engine::cancel_with(&db, &staging, id).unwrap();
        let row = db
            .list_transfers(None, None)
            .unwrap()
            .into_iter()
            .find(|r| r.transfer_id == id)
            .expect("cancel must not delete the row a UI is still showing");
        // spec 4.2 spells it with ONE 'l'.
        assert_eq!(row.state, "canceled");
    }

    // Deviation from the brief: build the manifest with ONE binary item
    // (Item::from_file) so enqueue actually stages a file, then assert both the
    // pending row and the staged file. Manifest::text has no binary items and
    // would stage nothing, making the brief's staging-dir assertion vacuous.
    #[test]
    fn enqueue_stages_files_and_creates_pending_row() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();

        let manifest = crate::manifest::Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![
                crate::manifest::Item::from_file(0, &f, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            ],
        )
        .unwrap();

        enqueue(
            &db,
            &staging,
            &[9u8; 16],
            &manifest,
            std::slice::from_ref(&f),
        )
        .unwrap();

        let due = db.due_outbox(crate::manifest::now_ms() as i64).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].state, "pending");
        assert!(staging.staged_path(&manifest.payload_id, 0).exists());
    }

    // D2: a full disk while staging must reach the batch driver as NO_SPACE,
    // so the plan pauses NO_SPACE and Retry works after the user frees space.
    #[test]
    fn a_full_disk_while_staging_gives_a_no_space_error() {
        for kind in [
            std::io::ErrorKind::StorageFull,
            std::io::ErrorKind::QuotaExceeded,
        ] {
            let e = stage_error(crate::CoreError::Io(std::io::Error::from(kind)));
            assert!(e.to_string().contains("NO_SPACE"), "{kind:?}: {e}");
        }
        let other = stage_error(crate::CoreError::Io(std::io::Error::from(
            std::io::ErrorKind::NotFound,
        )));
        assert!(!other.to_string().contains("NO_SPACE"));
    }

    // The final review (I2): a staging failure left the staged files of the
    // items before it on disk until the next app start. Item 1 has no source
    // file, so its stage fails after item 0 was staged.
    #[test]
    fn a_staging_failure_removes_the_partial_staged_directory() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let a = src.path().join("a.bin");
        let b = src.path().join("b.bin");
        std::fs::write(&a, b"first").unwrap();
        std::fs::write(&b, b"second").unwrap();
        let manifest = crate::manifest::Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![
                crate::manifest::Item::from_file(0, &a, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
                crate::manifest::Item::from_file(1, &b, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            ],
        )
        .unwrap();
        // The source of item 1 goes away after the manifest is built.
        std::fs::remove_file(&b).unwrap();

        let result = enqueue(&db, &staging, &[9u8; 16], &manifest, &[a, b]);

        assert!(result.is_err());
        let dir = root.path().join(hex::encode(manifest.payload_id));
        assert!(
            !dir.exists(),
            "the staged directory of the payload must be removed"
        );
        assert!(db.get_outbox(&manifest.payload_id).unwrap().is_none());
        assert!(db.list_outbox_for_peer(&[9u8; 16]).unwrap().is_empty());
    }

    // R-A: the brief's only test never exercises the worker loop, so the drain
    // itself is untested. No sockets here: the drain closure is a plain Fn.
    #[tokio::test]
    async fn worker_drains_due_row_on_notify() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());

        let manifest = crate::manifest::Manifest::text("queued");
        let row_id = enqueue(&db, &staging, &[9u8; 16], &manifest, &[]).unwrap();

        let (seen_tx, mut seen_rx) = tokio::sync::mpsc::channel::<[u8; 16]>(1);
        let worker = OutboxWorker::spawn(db.clone(), move |row| {
            let _ = seen_tx.try_send(row.id);
        });
        worker.notify_peer_online([9u8; 16]);

        let drained = tokio::time::timeout(std::time::Duration::from_secs(5), seen_rx.recv())
            .await
            .expect("worker did not drain within 5s")
            .expect("drain channel closed");
        assert_eq!(drained, row_id);

        // 'sending' is not 'pending', so the row leaves the due set.
        assert!(db.due_outbox(i64::MAX).unwrap().is_empty());
        worker.shutdown();
    }

    // Mixed batch: the file is item index 1 but the FIRST (only) binary item, so
    // the old enumerate()-over-binary_items() staged files[0] -- the wrong slot.
    #[test]
    fn enqueue_stages_the_file_of_a_mixed_text_file_batch() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("b.bin");
        std::fs::write(&f, b"data").unwrap();

        let manifest = crate::manifest::Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![
                crate::manifest::Item::text(0, "note"),
                crate::manifest::Item::from_file(1, &f, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            ],
        )
        .unwrap();

        // `files` is indexed by item index: slot 0 empty, slot 1 the file.
        let mut files: Vec<PathBuf> = vec![PathBuf::new()];
        files.push(f.clone());
        enqueue(&db, &staging, &[9u8; 16], &manifest, &files).unwrap();

        assert!(
            staging.staged_path(&manifest.payload_id, 1).exists(),
            "the file item (index 1) must be the one staged"
        );
    }

    // B2: total_bytes must be the bytes that will actually be SENT, and a
    // non-binary item is never staged, never sent and never written. A Text
    // item normally leaves size None (Item::text sets no size), so the sum
    // below accidentally worked -- but the receiver trusts item.size off the
    // wire, so any peer can put a size on a Text item. Counting it claims
    // bytes that do not exist.
    #[test]
    fn enqueue_excludes_a_sized_non_binary_item_from_total_bytes() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("c.bin");
        std::fs::write(&f, vec![7u8; 123]).unwrap();

        let mut text = crate::manifest::Item::text(0, "note");
        text.size = Some(999); // a hostile/legacy peer may claim any size
        let manifest = crate::manifest::Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![
                text,
                crate::manifest::Item::from_file(1, &f, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            ],
        )
        .unwrap();

        let mut files: Vec<PathBuf> = vec![PathBuf::new()];
        files.push(f.clone());
        let id = enqueue(&db, &staging, &[9u8; 16], &manifest, &files).unwrap();

        // Only the 123-byte binary item counts. The Text item is still an ITEM.
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().total_bytes, 123);
        let row = db.get_transfer(&id).unwrap().unwrap();
        assert_eq!(row.bytes_total, 123);
        assert_eq!(row.item_count, 2);
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn battery_saver_slows_polling() {
        let normal = DrainPolicy::default();
        let saver = DrainPolicy {
            battery_saver: true,
            ..DrainPolicy::default()
        };
        assert!(saver.effective_poll_interval() > normal.effective_poll_interval());
    }
}
