// Task 4b (spec section 15): the 30 minute delivery limit counts from the
// first dial. The outbox table holds the clock in the nullable column
// `first_dial_at`. `Db::migrate` adds the column to an old database.
//   cargo test -p daak-core --test outbox_first_dial
use std::sync::Arc;
use std::time::{Duration, Instant};

use daak_core::engine::{Engine, EngineConfig, EngineEvent};
use daak_core::manifest::Manifest;
use daak_core::outbox::enqueue;
use daak_core::staging::Staging;
use daak_core::store::outbox::OutboxRow;
use daak_core::store::pairings::Pairing;
use daak_core::store::Db;

/// The outbox table of an app before Task 4b. It has no `first_dial_at`.
const OLD_OUTBOX_TABLE: &str = r#"
    CREATE TABLE outbox (
      id              BLOB PRIMARY KEY,
      payload_id      BLOB NOT NULL,
      peer_device_id  BLOB NOT NULL,
      manifest        BLOB NOT NULL,
      total_bytes     INTEGER NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      state           TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
"#;

/// The INSERT of an app before Task 4b.
const OLD_INSERT: &str = r#"INSERT INTO outbox
     (id, payload_id, peer_device_id, manifest, total_bytes, attempts,
      next_attempt_at, state, created_at, updated_at)
   VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)"#;

/// The SELECT of an app before Task 4b (`get_outbox`).
const OLD_SELECT: &str = "SELECT id, payload_id, peer_device_id, manifest, total_bytes, attempts,
        next_attempt_at, state, created_at, updated_at
   FROM outbox WHERE id = ?1";

fn old_insert(db: &Db, id: u8, state: &str) {
    db.conn()
        .execute(
            OLD_INSERT,
            rusqlite::params![
                &[id; 16][..],
                &[id; 16][..],
                &[7u8; 16][..],
                vec![1u8, 2, 3],
                10i64,
                4i64,
                50i64,
                state,
                20i64,
                30i64
            ],
        )
        .unwrap();
}

fn first_dial_columns(db: &Db) -> usize {
    db.conn()
        .query_row(
            "SELECT COUNT(1) FROM pragma_table_info('outbox') WHERE name = 'first_dial_at'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap() as usize
}

#[test]
fn migration_adds_first_dial_at_once_and_keeps_old_rows() {
    let db = Db::open_in_memory().unwrap();
    db.conn().execute_batch(OLD_OUTBOX_TABLE).unwrap();
    old_insert(&db, 1, "pending");
    assert_eq!(first_dial_columns(&db), 0, "the old schema has no column");

    db.migrate().unwrap();
    assert_eq!(first_dial_columns(&db), 1);
    // A second start runs the migration again. It adds nothing.
    db.migrate().unwrap();
    assert_eq!(first_dial_columns(&db), 1, "the migration is idempotent");

    let row = db.get_outbox(&[1u8; 16]).unwrap().unwrap();
    assert_eq!(
        row,
        OutboxRow {
            id: [1u8; 16],
            payload_id: [1u8; 16],
            peer_device_id: [7u8; 16],
            manifest: vec![1, 2, 3],
            total_bytes: 10,
            attempts: 4,
            next_attempt_at: 50,
            state: "pending".into(),
            created_at: 20,
            updated_at: 30,
            first_dial_at: None,
        },
        "the old row keeps every value and has no clock"
    );

    // A new database gets the column from the same migration.
    let fresh = Db::open_in_memory().unwrap();
    fresh.migrate().unwrap();
    assert_eq!(first_dial_columns(&fresh), 1);
}

#[test]
fn an_older_app_reads_a_database_with_the_extra_column() {
    let db = Db::open_in_memory().unwrap();
    db.migrate().unwrap();
    // The new app writes a row with a clock.
    db.enqueue_outbox(&OutboxRow {
        id: [1u8; 16],
        payload_id: [1u8; 16],
        peer_device_id: [7u8; 16],
        manifest: vec![9],
        total_bytes: 5,
        attempts: 2,
        next_attempt_at: 60,
        state: "pending".into(),
        created_at: 40,
        updated_at: 45,
        first_dial_at: Some(41),
    })
    .unwrap();

    // An older app names its columns, so the extra column does not break
    // its SELECT.
    let conn = db.conn();
    let (id, total, attempts, state, created): (Vec<u8>, i64, i64, String, i64) = conn
        .query_row(OLD_SELECT, rusqlite::params![&[1u8; 16][..]], |r| {
            Ok((r.get(0)?, r.get(4)?, r.get(5)?, r.get(7)?, r.get(8)?))
        })
        .unwrap();
    assert_eq!(id, vec![1u8; 16]);
    assert_eq!(
        (total, attempts, state.as_str(), created),
        (5, 2, "pending", 40)
    );
    drop(conn);

    // An older app also writes rows. The column is nullable, so its INSERT
    // works and the row has no clock.
    old_insert(&db, 2, "pending");
    assert_eq!(
        db.get_outbox(&[2u8; 16]).unwrap().unwrap().first_dial_at,
        None
    );
}

// The app was closed for longer than the limit while a row waited `paused`.
// The first drain after the launch claims the row. The drain reads the
// stored clock from the database, keeps it, and fails the row with the limit
// text.
#[tokio::test]
async fn paused_row_past_the_limit_fails_on_the_first_drain_after_launch() {
    const PEER: [u8; 16] = [5u8; 16];
    let db = Arc::new(Db::open_in_memory().unwrap());
    db.migrate().unwrap();
    db.upsert_pairing(&Pairing {
        peer_device_id: PEER,
        state: "trusted".into(),
        paired_at: 0,
        verify_key: [1u8; 32],
        static_dh_pub: [2u8; 32],
        label: None,
    })
    .unwrap();
    // A closed port refuses the dial at once.
    let closed = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap()
    };
    db.set_peer_addr(&PEER, closed).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let staging = Staging::new(dir.path().to_path_buf());
    let id = enqueue(&db, &staging, &PEER, &Manifest::text("queued"), &[]).unwrap();

    // The state before the app closed: 40 attempts, the first dial 1900 s ago,
    // and the row due now.
    let now = (daak_core::manifest::now_ms() / 1000) as i64;
    let first = now - 1_900;
    db.conn()
        .execute(
            "UPDATE outbox SET attempts = 40, first_dial_at = ?2, next_attempt_at = ?3,
                    updated_at = ?2 WHERE id = ?1",
            rusqlite::params![&id[..], first, now - 1],
        )
        .unwrap();
    db.set_transfer_state(&id, "paused").unwrap();

    let store = Arc::new(daak_core::crypto::secret_store::MemorySecretStore::default());
    let identity = daak_core::crypto::identity::import_from_store(store.as_ref()).unwrap();
    let engine = Engine::start(EngineConfig {
        display_name: "self".into(),
        listen_addr: "127.0.0.1:0".parse().unwrap(),
        out_dir: dir.path().join("out"),
        identity,
        db: db.clone(),
    })
    .await
    .unwrap();
    let mut events = engine.events();

    let t0 = Instant::now();
    let mut error = None;
    while error.is_none() && t0.elapsed() < Duration::from_secs(15) {
        if let Ok(Ok(EngineEvent::TransferFailed {
            transfer_id,
            error: e,
        })) = tokio::time::timeout(Duration::from_millis(500), events.recv()).await
        {
            if transfer_id == id {
                error = Some(e);
            }
        }
    }
    assert_eq!(error.as_deref(), Some("Not delivered after 30 minutes"));
    let row = db.get_outbox(&id).unwrap().unwrap();
    assert_eq!(row.state, "failed");
    assert_eq!(
        row.attempts, 40,
        "the first drain after launch fails the row"
    );
    assert_eq!(
        row.first_dial_at,
        Some(first),
        "the drain used the stored clock and kept it"
    );
    assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "failed");
    engine.shutdown().await.unwrap();
}
