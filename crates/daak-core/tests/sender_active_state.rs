//! Task 3: the sender row reads `active` while it sends.
//!
//! A TCP proxy sits between engine A (the sender) and engine B (the
//! receiver). The proxy forwards the bytes from A to B up to a hold point.
//! Then it stops and tells the test. The test then reads the sender row while
//! the send is in flight. The test releases the proxy, or it cuts the
//! connection. No step waits for a fixed time.
//!
//! The hold point is after the handshake and the manifest (both are much
//! smaller than `HOLD_AT`) and inside the first chunk. So the sender has
//! started the chunks when the test reads the row.
//!
//! Binds sockets, so it needs an unsandboxed run.

mod support;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use daak_core::engine::{Engine, EngineConfig, EngineEvent};
use daak_core::manifest::{from_picked_paths, DeviceRef, CHUNK_SIZE_MIN};
use daak_core::pairing::PairMode;
use daak_core::store::Db;
use support::{bytes_of_len, CHUNK};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast::Receiver;
use tokio::sync::Notify;

/// The proxy holds the A to B direction after this byte count.
const HOLD_AT: u64 = 32 * 1024;
/// 2 chunks. The kernel socket buffers hold all of it, so the sender writes
/// every chunk while the proxy holds.
const FILE_LEN: usize = CHUNK * 2;

#[derive(Default)]
struct GateState {
    a_to_b: u64,
    hold_at: Option<u64>,
    /// When the proxy wakes from a hold, close both sockets.
    cut: bool,
    /// Close each new connection at once.
    refuse: bool,
}

#[derive(Default)]
struct Gate {
    st: Mutex<GateState>,
    reached: Notify,
    release: Notify,
}

impl Gate {
    fn hold_at(&self, at: u64) {
        let mut s = self.st.lock().unwrap();
        s.hold_at = Some(s.a_to_b + at);
    }

    async fn wait_held(&self) {
        tokio::time::timeout(Duration::from_secs(30), self.reached.notified())
            .await
            .expect("the proxy never reached the hold point");
    }

    fn release(&self) {
        self.release.notify_one();
    }

    /// Close the held connection. `refuse` also closes each later connection.
    fn cut(&self, refuse: bool) {
        {
            let mut s = self.st.lock().unwrap();
            s.cut = true;
            s.refuse = refuse;
        }
        self.release.notify_one();
    }
}

async fn proxy(upstream: std::net::SocketAddr) -> (std::net::SocketAddr, Arc<Gate>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let gate = Arc::new(Gate::default());
    let g = gate.clone();
    tokio::spawn(async move {
        loop {
            let Ok((a, _)) = listener.accept().await else {
                return;
            };
            if g.st.lock().unwrap().refuse {
                continue;
            }
            tokio::spawn(pipe(a, upstream, g.clone()));
        }
    });
    (addr, gate)
}

async fn pipe(a: TcpStream, upstream: std::net::SocketAddr, gate: Arc<Gate>) {
    let Ok(b) = TcpStream::connect(upstream).await else {
        return;
    };
    let (mut ar, mut aw) = a.into_split();
    let (mut br, mut bw) = b.into_split();
    let back = tokio::spawn(async move {
        let _ = tokio::io::copy(&mut br, &mut aw).await;
    });
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = match ar.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let (take, hold) = {
            let mut s = gate.st.lock().unwrap();
            let take = match s.hold_at {
                Some(k) => (k.saturating_sub(s.a_to_b) as usize).min(n),
                None => n,
            };
            s.a_to_b += take as u64;
            let hold = s.hold_at.is_some_and(|k| s.a_to_b >= k);
            if hold {
                s.hold_at = None;
            }
            (take, hold)
        };
        if bw.write_all(&buf[..take]).await.is_err() {
            break;
        }
        if hold {
            gate.reached.notify_one();
            gate.release.notified().await;
            let cut = std::mem::take(&mut gate.st.lock().unwrap().cut);
            if cut {
                back.abort();
                return;
            }
            gate.st.lock().unwrap().a_to_b += (n - take) as u64;
            if bw.write_all(&buf[take..n]).await.is_err() {
                break;
            }
        }
    }
    let _ = bw.shutdown().await;
    let _ = back.await;
}

async fn engine(name: &str, out: PathBuf) -> (Arc<Engine>, Arc<Db>) {
    std::env::set_var("DAAK_MDNS_OFF_LAN", "1");
    let store = Arc::new(daak_core::crypto::secret_store::MemorySecretStore::default());
    let identity = daak_core::crypto::identity::import_from_store(store.as_ref()).unwrap();
    let db = Arc::new(Db::open_in_memory().unwrap());
    db.migrate().unwrap();
    let engine = Engine::start(EngineConfig {
        display_name: name.into(),
        listen_addr: "127.0.0.1:0".parse().unwrap(),
        out_dir: out,
        identity,
        db: db.clone(),
    })
    .await
    .unwrap();
    (Arc::new(engine), db)
}

struct Pair {
    a: Arc<Engine>,
    a_db: Arc<Db>,
    b: Arc<Engine>,
    b_id: [u8; 16],
    gate: Arc<Gate>,
    _a_out: tempfile::TempDir,
    _b_out: tempfile::TempDir,
    src: tempfile::TempDir,
}

/// Two paired engines. A reaches B only through the proxy.
async fn pair() -> Pair {
    let a_out = tempfile::tempdir().unwrap();
    let b_out = tempfile::tempdir().unwrap();
    let (a, a_db) = engine("a", a_out.path().to_path_buf()).await;
    let (b, _b_db) = engine("b", b_out.path().to_path_buf()).await;
    let b_id = b.pairing_bundle().await.identity.device_id;
    b.offer_pairing(a.pairing_bundle().await, PairMode::Qr, None)
        .await
        .unwrap();
    let b_srv = b.clone();
    let server = tokio::spawn(async move { b_srv.accept_pairing_once().await.unwrap() });
    a.pair_with(b.local_addr(), b.pairing_bundle().await)
        .await
        .unwrap();
    server.await.unwrap();
    let (proxy_addr, gate) = proxy(b.local_addr()).await;
    a.note_peer(b_id, "b", proxy_addr).await;
    a.note_peer_version(b_id, daak_core::discovery::mdns::PROTO_VERSION);
    Pair {
        a,
        a_db,
        b,
        b_id,
        gate,
        _a_out: a_out,
        _b_out: b_out,
        src: tempfile::tempdir().unwrap(),
    }
}

/// Queue one file of `FILE_LEN` bytes from A to B, with the proxy armed.
async fn send_held(p: &Pair) -> [u8; 16] {
    send_held_len(p, FILE_LEN).await
}

/// Queue one file of `len` bytes from A to B, with the proxy armed.
async fn send_held_len(p: &Pair, len: usize) -> [u8; 16] {
    let file = p.src.path().join("payload.bin");
    std::fs::write(&file, bytes_of_len(7, len)).unwrap();
    let me = DeviceRef {
        device_id: [0u8; 16],
        name: "a".into(),
    };
    let (manifest, sources) = from_picked_paths(me, &[file], CHUNK_SIZE_MIN).unwrap();
    p.gate.hold_at(HOLD_AT);
    p.a.enqueue_outbox_send(p.b_id, manifest, sources)
        .await
        .unwrap()
}

fn row(db: &Db, id: &[u8; 16]) -> (String, u64, u64) {
    let r = db.get_transfer(id).unwrap().expect("the sender row exists");
    (r.state, r.bytes_done, r.bytes_total)
}

/// Poll the sender row until `ok` holds. The drain writes `paused` with no
/// event, so a poll is the only signal.
async fn wait_row(db: &Db, id: &[u8; 16], what: &str, ok: impl Fn(&str) -> bool) -> String {
    for _ in 0..1500 {
        let (state, _, _) = row(db, id);
        if ok(&state) {
            return state;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out: {what}");
}

/// Wait for the event that `stop` accepts. Returns the progress values of `id`
/// that came before it, and the progress value it carries.
async fn progress_until(
    rx: &mut Receiver<EngineEvent>,
    id: [u8; 16],
    stop: impl Fn(&EngineEvent) -> bool,
) -> Vec<(u64, u64)> {
    let mut seen = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if let EngineEvent::TransferProgress {
                        transfer_id,
                        bytes_done,
                        bytes_total,
                    } = &ev
                    {
                        if *transfer_id == id {
                            seen.push((*bytes_done, *bytes_total));
                        }
                    }
                    if stop(&ev) {
                        return;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(e) => panic!("event channel closed: {e}"),
            }
        }
    })
    .await
    .expect("the awaited event never came");
    seen
}

fn is_done(id: [u8; 16]) -> impl Fn(&EngineEvent) -> bool {
    move |ev| matches!(ev, EngineEvent::TransferDone { transfer_id } if *transfer_id == id)
}

fn assert_monotonic_and_capped(seen: &[(u64, u64)], total: u64) {
    for w in seen.windows(2) {
        assert!(w[1].0 >= w[0].0, "bytes_done went down: {seen:?}");
    }
    for (done, t) in seen {
        assert_eq!(*t, total, "bytes_total changed: {seen:?}");
        assert!(*done <= total, "bytes_done is above the total: {seen:?}");
    }
}

#[tokio::test]
async fn sender_row_is_active_during_a_send() {
    let p = pair().await;
    let mut a_rx = p.a.events();
    let id = send_held(&p).await;
    p.gate.wait_held().await;

    let (state, done, total) = row(&p.a_db, &id);
    assert_eq!(state, "active", "the sender row must read active mid-send");
    assert!(done <= total);

    p.gate.release();
    progress_until(&mut a_rx, id, is_done(id)).await;
    assert_eq!(row(&p.a_db, &id).0, "done");
    drop(p.b);
}

#[tokio::test]
async fn bytes_done_rises_and_never_exceeds_total() {
    let p = pair().await;
    let mut a_rx = p.a.events();
    let id = send_held(&p).await;
    p.gate.wait_held().await;
    let (state, done, total) = row(&p.a_db, &id);
    assert_eq!(state, "active");
    assert!(done <= total, "{done} > {total}");

    p.gate.release();
    let seen = progress_until(&mut a_rx, id, is_done(id)).await;
    assert!(!seen.is_empty(), "the sender reported no progress");
    assert_monotonic_and_capped(&seen, FILE_LEN as u64);
    assert_eq!(seen.last().copied(), Some((total, total)));
    assert_eq!(row(&p.a_db, &id), ("done".into(), total, total));
}

#[tokio::test]
async fn failed_send_leaves_active() {
    let p = pair().await;
    let id = send_held(&p).await;
    p.gate.wait_held().await;
    assert_eq!(row(&p.a_db, &id).0, "active");

    // The connection drops, and B refuses the re-dial. The attempt fails.
    p.gate.cut(true);
    let state = wait_row(&p.a_db, &id, "the row left active", |s| s != "active").await;
    assert!(
        state == "paused" || state == "failed",
        "a failed attempt must settle paused or failed, not {state}"
    );
}

#[tokio::test]
async fn cancel_during_active_ends_the_row() {
    let p = pair().await;
    let mut b_rx = p.b.events();
    let id = send_held(&p).await;
    p.gate.wait_held().await;
    assert_eq!(row(&p.a_db, &id).0, "active");

    p.a.cancel(id).unwrap();
    assert_eq!(row(&p.a_db, &id).0, "canceled");

    // The drain is still in flight. The sender already wrote every chunk into
    // the socket buffers, so it finishes with no read of the staged copy.
    p.gate.release();
    progress_until(&mut b_rx, id, is_done(id)).await;
    // The drain end must not relabel the canceled row.
    assert_eq!(row(&p.a_db, &id).0, "canceled");
}

/// A cancel during a send, then a re-dial inside the same drain. The re-dial
/// must not mark the canceled row `active` again.
///
/// `Engine::cancel` deletes the staged copy, so a second attempt fails before
/// any chunk and gives no signal to wait for. This test writes the two rows
/// that `cancel_with` writes, and keeps the staged copy. So the second attempt
/// runs to the end, and B reports it done.
#[tokio::test]
async fn a_redial_after_a_cancel_does_not_mark_the_row_active() {
    let p = pair().await;
    let mut b_rx = p.b.events();
    let id = send_held(&p).await;
    p.gate.wait_held().await;
    assert_eq!(row(&p.a_db, &id).0, "active");

    assert!(p.a_db.cancel_outbox(&id).unwrap());
    p.a_db.set_transfer_state(&id, "canceled").unwrap();

    // Cut the connection but accept the re-dial, so the drain sends again.
    p.gate.cut(false);
    progress_until(&mut b_rx, id, is_done(id)).await;
    assert_eq!(row(&p.a_db, &id).0, "canceled");
}

#[tokio::test]
async fn startup_recovery_clears_a_stale_active_row() {
    let p = pair().await;
    let id = send_held(&p).await;
    p.gate.wait_held().await;
    assert_eq!(row(&p.a_db, &id).0, "active");

    // A kill leaves the row as it is. The next start runs this recovery
    // before it accepts work (`Engine::start`).
    p.a.shutdown().await.unwrap();
    p.a_db.reconcile_on_startup().unwrap();
    assert_eq!(row(&p.a_db, &id).0, "queued");
    assert_eq!(p.a_db.get_outbox(&id).unwrap().unwrap().state, "pending");
    assert!(p.a_db.list_transfers_by_state("active").unwrap().is_empty());
}

#[tokio::test]
async fn resumed_send_never_lowers_bytes_done() {
    // 32 chunks, much more than the socket buffers hold. So attempt 2 blocks
    // in the middle of the file while the proxy holds it.
    let len = CHUNK * 32;
    let total = len as u64;
    let p = pair().await;
    let id = send_held_len(&p, len).await;
    p.gate.wait_held().await;
    assert_eq!(row(&p.a_db, &id).0, "active");

    // Attempt 1 reported this value. B holds no full chunk yet, so B holds
    // much less. On a real link attempt 1 counts the bytes in the socket
    // buffers, which B never got.
    let seeded = total - CHUNK as u64;
    p.a_db.set_bytes_done(&id, seeded).unwrap();
    let mut a_rx = p.a.events();

    // The connection drops inside the first chunk. The re-dial resumes from
    // the bytes that B holds. The proxy holds attempt 2 too.
    p.gate.hold_at(HOLD_AT);
    p.gate.cut(false);
    p.gate.wait_held().await;
    assert!(row(&p.a_db, &id).1 >= seeded);
    // The progress gate reports at most once each 100 ms. This wait lets the
    // next chunk of attempt 2 report a value. It does not stall the receiver:
    // the proxy does.
    tokio::time::sleep(Duration::from_millis(150)).await;
    p.gate.release();

    let seen = progress_until(&mut a_rx, id, is_done(id)).await;
    assert!(!seen.is_empty(), "attempt 2 reported no progress");
    assert_monotonic_and_capped(&seen, total);
    for (done, _) in &seen {
        assert!(*done >= seeded, "bytes_done went below {seeded}: {seen:?}");
    }
    let (state, done, row_total) = row(&p.a_db, &id);
    assert_eq!((state.as_str(), done, row_total), ("done", total, total));
}
