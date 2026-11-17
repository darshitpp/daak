// Task 1 (sender previews): the engine keeps the source path of each binary
// item of a queued send, in the table `outbound_sources`. The thread reads it
// as `sourcePath`.
//   DAAK_MDNS_OFF_LAN=1 cargo test -p daak-core --test outbound_sources
use std::path::PathBuf;

use daak_core::manifest::{DeviceRef, Item, Manifest, CHUNK_SIZE_DEFAULT};
use daak_core::outbox::enqueue;
use daak_core::staging::Staging;
use daak_core::store::transfers::TransferRow;
use daak_core::store::Db;

fn db() -> Db {
    let db = Db::open_in_memory().unwrap();
    db.migrate().unwrap();
    db
}

fn transfer(id: u8) -> TransferRow {
    TransferRow {
        transfer_id: [id; 16],
        payload_id: [id; 16],
        peer_device_id: [3u8; 16],
        direction: "out".into(),
        kind: "media".into(),
        state: "queued".into(),
        bytes_total: 1,
        bytes_done: 0,
        item_count: 2,
        created_at: 1,
        updated_at: 1,
        manifest: vec![1],
        error: None,
    }
}

fn sender() -> DeviceRef {
    DeviceRef {
        device_id: [9u8; 16],
        name: "local".into(),
    }
}

#[test]
fn outbound_source_round_trips() {
    let db = db();
    db.upsert_transfer(&transfer(1)).unwrap();
    db.put_outbound_source(&[1u8; 16], 1, "/a/b.jpg").unwrap();
    db.put_outbound_source(&[1u8; 16], 0, "/a/c.jpg").unwrap();
    let mut got = db.outbound_sources(&[1u8; 16]).unwrap();
    got.sort();
    assert_eq!(
        got,
        vec![(0, "/a/c.jpg".to_string()), (1, "/a/b.jpg".to_string())]
    );
    assert!(db.outbound_sources(&[2u8; 16]).unwrap().is_empty());
}

#[test]
fn put_twice_for_the_same_item_keeps_the_last_path() {
    let db = db();
    db.upsert_transfer(&transfer(1)).unwrap();
    db.put_outbound_source(&[1u8; 16], 1, "/old.jpg").unwrap();
    db.put_outbound_source(&[1u8; 16], 1, "/new.jpg").unwrap();
    assert_eq!(
        db.outbound_sources(&[1u8; 16]).unwrap(),
        vec![(1, "/new.jpg".to_string())]
    );
}

// No code path deletes a `transfers` row today, so this test uses raw SQL.
#[test]
fn deleting_the_transfer_deletes_its_sources() {
    let db = db();
    db.upsert_transfer(&transfer(1)).unwrap();
    db.upsert_transfer(&transfer(2)).unwrap();
    db.put_outbound_source(&[1u8; 16], 0, "/a.jpg").unwrap();
    db.put_outbound_source(&[2u8; 16], 0, "/b.jpg").unwrap();
    db.conn()
        .execute(
            "DELETE FROM transfers WHERE transfer_id = ?1",
            [&[1u8; 16][..]],
        )
        .unwrap();
    assert!(db.outbound_sources(&[1u8; 16]).unwrap().is_empty());
    assert_eq!(db.outbound_sources(&[2u8; 16]).unwrap().len(), 1);
}

#[test]
fn an_old_database_without_the_table_gets_it_and_reads_empty() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.db");
    {
        // The schema before this task: the new table does not exist.
        let db = Db::open(&path).unwrap();
        db.migrate().unwrap();
        db.conn()
            .execute_batch("DROP TABLE outbound_sources")
            .unwrap();
        db.upsert_transfer(&transfer(1)).unwrap();
    }
    let db = Db::open(&path).unwrap();
    db.migrate().unwrap();
    assert!(db.outbound_sources(&[1u8; 16]).unwrap().is_empty());
    db.put_outbound_source(&[1u8; 16], 0, "/a.jpg").unwrap();
    assert_eq!(db.outbound_sources(&[1u8; 16]).unwrap().len(), 1);
}

fn mixed_manifest(f: &std::path::Path) -> Manifest {
    Manifest::batch(
        sender(),
        vec![
            Item::text(0, "note"),
            Item::from_file(1, f, CHUNK_SIZE_DEFAULT).unwrap(),
        ],
    )
    .unwrap()
}

#[test]
fn enqueue_records_the_source_path_of_each_binary_item_and_none_for_text() {
    let db = db();
    let root = tempfile::tempdir().unwrap();
    let staging = Staging::new(root.path().to_path_buf());
    let src = tempfile::tempdir().unwrap();
    let f = src.path().join("a.jpg");
    std::fs::write(&f, b"data").unwrap();
    let manifest = mixed_manifest(&f);
    let files: Vec<PathBuf> = vec![PathBuf::new(), f.clone()];
    let id = enqueue(&db, &staging, &[9u8; 16], &manifest, &files).unwrap();
    assert_eq!(
        db.outbound_sources(&id).unwrap(),
        vec![(1, f.to_string_lossy().into_owned())]
    );
}

#[test]
fn enqueue_with_fewer_files_than_items_records_only_the_given_ones() {
    let db = db();
    let root = tempfile::tempdir().unwrap();
    let staging = Staging::new(root.path().to_path_buf());
    let src = tempfile::tempdir().unwrap();
    let a = src.path().join("a.jpg");
    let b = src.path().join("b.jpg");
    std::fs::write(&a, b"aa").unwrap();
    std::fs::write(&b, b"bb").unwrap();
    let manifest = Manifest::batch(
        sender(),
        vec![
            Item::from_file(0, &a, CHUNK_SIZE_DEFAULT).unwrap(),
            Item::from_file(1, &b, CHUNK_SIZE_DEFAULT).unwrap(),
        ],
    )
    .unwrap();
    let id = enqueue(
        &db,
        &staging,
        &[9u8; 16],
        &manifest,
        std::slice::from_ref(&a),
    )
    .unwrap();
    assert_eq!(
        db.outbound_sources(&id).unwrap(),
        vec![(0, a.to_string_lossy().into_owned())]
    );
}

#[test]
fn the_source_rows_survive_reopening_the_database() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("d.db");
    let root = tempfile::tempdir().unwrap();
    let staging = Staging::new(root.path().to_path_buf());
    let src = tempfile::tempdir().unwrap();
    let f = src.path().join("a.jpg");
    std::fs::write(&f, b"data").unwrap();
    let manifest = mixed_manifest(&f);
    let id = {
        let db = Db::open(&path).unwrap();
        db.migrate().unwrap();
        enqueue(
            &db,
            &staging,
            &[9u8; 16],
            &manifest,
            &[PathBuf::new(), f.clone()],
        )
        .unwrap()
    };
    let db = Db::open(&path).unwrap();
    db.migrate().unwrap();
    assert_eq!(
        db.outbound_sources(&id).unwrap(),
        vec![(1, f.to_string_lossy().into_owned())]
    );
}
