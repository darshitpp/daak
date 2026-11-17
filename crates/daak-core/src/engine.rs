use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use rand::Rng;
use tokio::sync::{broadcast, mpsc, Mutex};
use tracing::Instrument;

use crate::control::{Hello, ListenAddr};
use crate::crypto::identity::{verify_static_binding, Identity, IdentityPublic};
use crate::diag::{log_err, short_id};
use crate::discovery::beacon::{pairing_presence_key, SealedBeacon};
use crate::discovery::status::{Liveness, StatusChange};
use crate::discovery::{
    advertise_bind_ip, Advertiser, Browser, DiscoveryEvent, PeerAnnounce, Presence, PresenceSocket,
    PresenceState,
};
use crate::error::{ensure_proto_compatible, CoreError, Result};
use crate::framing::RecordType;
use crate::manifest::{Manifest, PayloadKind};
use crate::net::secure::recv_secure_transfer;
use crate::net::tcp;
use crate::net::Connection;
use crate::observability::{Observability, TraceLine};
use crate::outbox::{DrainPolicy, DrainTrigger, OutboxWorker};
use crate::pairing::{PairMode, PairingBundle};
use crate::session::{BoxConnect, BoxFutureConn, SessionRegistry, SharedSessions, TcpConn};
use crate::staging::Staging;
use crate::store::inbox::InboxRow;
use crate::store::outbox::OutboxRow;
use crate::store::pairings::Pairing;
use crate::store::transfers::TransferRow;
use crate::store::Db;
use crate::transfer::Quarantine;

/// A rejected peer is a per-connection event; anything else is a listener fault.
fn accept_error_is_fatal(err: &crate::error::CoreError) -> bool {
    !matches!(err, crate::error::CoreError::Protocol(_))
}

/// Send one liveness event and record what the UI was told.
///
/// A FREE function, not only a method, because the presence receive loop and
/// the heartbeat loop run before `Engine` is built and hold the sender and the
/// set directly.
async fn announce_device_state(
    tx: &broadcast::Sender<EngineEvent>,
    announced_offline: &tokio::sync::Mutex<std::collections::HashSet<[u8; 16]>>,
    peer: [u8; 16],
    online: bool,
) {
    let _ = tx.send(EngineEvent::DeviceState {
        device_id: peer,
        online,
    });
    let mut set = announced_offline.lock().await;
    if online {
        set.remove(&peer);
    } else {
        set.insert(peer);
    }
}

/// Build one presence payload for the sealed announce loop.
///
/// PURE on purpose: the caller owns the source read and the monotonic `seq`.
fn presence_payload(
    device_id: [u8; 16],
    session_id: [u8; 16],
    name: String,
    state: PresenceState,
    seq: u64,
    now_ms: u64,
) -> Presence {
    Presence {
        device_id,
        session_id,
        name,
        state,
        seq,
        sent_at_ms: now_ms,
    }
}

/// The profile fields the announce loop publishes each tick.
///
/// A TRAIT so a unit test can stand in for `Profile` without a live mDNS
/// `Advertiser`. The announce loop builds every beacon through
/// [`presence_payload_from`], so a captured name or a hard-coded state cannot
/// reach a peer.
trait PresenceSource {
    fn session_id(&self) -> [u8; 16];
    fn resolved_name(&self) -> String;
    fn presence_state(&self) -> PresenceState;
}

impl PresenceSource for Profile {
    fn session_id(&self) -> [u8; 16] {
        self.session_id
    }

    fn resolved_name(&self) -> String {
        self.resolved_name.clone()
    }

    fn presence_state(&self) -> PresenceState {
        self.presence_state
    }
}

/// Build the payload from the CURRENT profile fields.
///
/// The announce loop calls this each tick with the locked profile, so a rename
/// or a `set_presence` reaches peers within one interval and the payload can
/// never carry a captured name or a hard-coded Online.
fn presence_payload_from<P: PresenceSource>(
    p: &P,
    device_id: [u8; 16],
    seq: u64,
    now_ms: u64,
) -> Presence {
    presence_payload(
        device_id,
        p.session_id(),
        p.resolved_name(),
        p.presence_state(),
        seq,
        now_ms,
    )
}

/// The settings key the display name lives under.
///
/// The value stored here is the BASE name the user asked for, never the
/// resolved one. A resolved name carries a LAN-collision suffix, so storing
/// it would make a device accumulate a suffix on every launch and make it
/// impossible to go back to the name that was typed.
const DISPLAY_NAME_KEY: &str = "display_name";

/// A JSON array of strings, for the one column that holds JSON: inbox
/// saved_paths, which both bridges parse with serde_json on the way out.
///
/// daak-core has no JSON dependency and does not get one for this: the value is
/// an array of OS paths, so the only characters needing escape are the quote,
/// the backslash and the C0 controls. A control byte is emitted as \u00XX
/// rather than passed through, because serde_json correctly rejects a raw
/// control inside a string and a row that will not parse bridges as `null`.
pub(crate) fn json_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('"');
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            }
        }
        out.push('"');
    }
    out.push(']');
    out
}

/// The reverse of `json_string_array`. It undoes exactly the escapes that the
/// encoder writes. Every other character is copied through unchanged. Input
/// that is not an array of strings gives an empty list.
pub(crate) fn parse_json_string_array(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.trim().chars();
    if chars.next() != Some('[') {
        return Vec::new();
    }
    loop {
        match chars.next() {
            Some('"') => {}
            Some(',') | Some(' ') => continue,
            Some(']') => return out,
            _ => return Vec::new(),
        }
        let mut cur = String::new();
        loop {
            match chars.next() {
                Some('"') => break,
                Some('\\') => match chars.next() {
                    Some('"') => cur.push('"'),
                    Some('\\') => cur.push('\\'),
                    Some('b') => cur.push('\u{8}'),
                    Some('f') => cur.push('\u{c}'),
                    Some('n') => cur.push('\n'),
                    Some('r') => cur.push('\r'),
                    Some('t') => cur.push('\t'),
                    Some('u') => {
                        let hex: String = chars.by_ref().take(4).collect();
                        match u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                            Some(c) => cur.push(c),
                            None => return Vec::new(),
                        }
                    }
                    _ => return Vec::new(),
                },
                Some(c) => cur.push(c),
                None => return Vec::new(),
            }
        }
        out.push(cur);
    }
}

pub struct EngineConfig {
    pub display_name: String,
    pub listen_addr: SocketAddr,
    pub out_dir: PathBuf,
    pub identity: Identity,
    pub db: Arc<Db>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
/// One row of the device list the UI shows. See Engine::peer_views.
pub struct PeerView {
    pub device_id: [u8; 16],
    /// The pairing label of a paired peer, empty when none is recorded. The
    /// engine never invents a name from the id.
    pub name: String,
    pub addr: Option<SocketAddr>,
    /// True only for a trusted pairing.
    pub paired: bool,
    /// Some for a paired peer only.
    pub presence: Option<PresenceState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceInfo {
    pub device_id: [u8; 16],
    pub name: String,
    pub addr: SocketAddr,
    /// R42g: the peer has a live pairing row with THIS device.
    ///
    /// Discovery and trust are two different facts and the map mixed them: an
    /// mDNS announce puts a peer here with no pairing at all, and the UI then
    /// offered Send to it, which the engine refused with "peer is not paired".
    /// The UI needs to tell the two apart to offer Pair instead.
    pub paired: bool,
}

#[derive(Debug, Clone)]
pub enum EngineEvent {
    DeviceFound(DeviceInfo),
    DeviceLost([u8; 16]),
    /// A pairing was revoked: by this device, or by the peer's unpair notice.
    PairingRevoked([u8; 16]),
    /// A trusted peer declared a new state in its sealed beacon. Emitted only
    /// on a change. DeviceState keeps meaning on-network or not.
    PeerPresence {
        device_id: [u8; 16],
        state: PresenceState,
    },
    /// A paired peer crossed the online/offline boundary.
    ///
    /// This is the sealed-beacon liveness signal, not a discovery fact: it is
    /// emitted only on a real transition, so the UI never sees a repeated
    /// online event for every beacon. DeviceLost stays the discovery event.
    DeviceState {
        device_id: [u8; 16],
        online: bool,
    },
    Presence {
        device_id: [u8; 16],
        state: PresenceState,
    },
    TransferProgress {
        transfer_id: [u8; 16],
        bytes_done: u64,
        bytes_total: u64,
    },
    /// One inbound ITEM settled. Emitted from receive_transfer's per-item loop
    /// right after that item's row is persisted, so an event never names a row
    /// that does not exist.
    ///
    /// Exactly the four fields BOTH bridges already carry: IpcEvent::TransferItem
    /// (crates/daak-ipc/src/lib.rs:181-186) and FfiEvent's TransferItemEvent
    /// (crates/daak-ffi/src/lib.rs:73-78) use the same four. A name field
    /// exists on ItemRow and would be free here, but adding it to only one
    /// bridge is exactly the per-bridge drift the Phase 4 rulings forbid -- the
    /// desktop and mobile views of one logical event must not differ. Whoever
    /// wires the name adds it to BOTH sides in one change.
    ///
    /// dest_path is None for a non-binary item, which is never materialised: a
    /// path there would name a file that can never exist.
    TransferItem {
        transfer_id: [u8; 16],
        item_index: u32,
        state: String,
        dest_path: Option<String>,
    },
    TransferDone {
        transfer_id: [u8; 16],
    },
    TransferFailed {
        transfer_id: [u8; 16],
        error: String,
    },
    /// A peer on this LAN announced a protocol version this build refuses
    /// (ensure_proto_compatible), so it is dropped from the device map and never
    /// becomes a sendable peer. It used to be a `tracing::warn!` and nothing
    /// else, which made the Open Design "update required" screen
    /// unimplementable without inventing version numbers: the UI had no way to
    /// learn a peer existed and was refused.
    ///
    /// `peer_version` and `our_version` are the two real numbers from
    /// PeerAnnounce.proto_version and manifest::MANIFEST_VERSION. `peer_name`
    /// and `peer_device_id` name WHO is out of step, so the screen can say
    /// "Kitchen Tablet needs a newer Daak" instead of "something is wrong".
    ///
    /// Emitted once per announcing peer per announce interval, not latched:
    /// the browser re-announces on a timer, and a UI that shows a stale
    /// "update needed" after the peer updated is worse than one that shows
    /// the current truth. A peer that has gone quiet simply stops being
    /// announced, so the row goes away with the device.
    IncompatiblePeer {
        peer_device_id: [u8; 16],
        peer_name: String,
        peer_version: u16,
        our_version: u16,
    },
    /// An inbound payload was received AND its inbox_history row was written.
    /// Carries the whole row, not the manifest: kind, summary, itemCount,
    /// receivedAt and savedPaths are what the UI needs, and the two bridges
    /// already have inbox_entry_json() for it. Emitted only when the row was
    /// actually persisted -- an event for a row that does not exist is a lie.
    InboxReceived(InboxRow),
    /// An inbound pairing's row was persisted by `db.upsert_pairing`. Emitted
    /// ONLY after that call returns Ok: an event for a pairing that is not in
    /// the database is a lie, exactly as for InboxReceived. Carries the peer's
    /// device id and nothing else -- the UI's whole use of it is refreshing the
    /// peer list, which the joiner needs on the same signal.
    PairingDone {
        device_id: [u8; 16],
    },
    /// The number of unsent outbox rows for a peer. Emitted with each presence
    /// change, so the UI can show "N queued" beside online/offline.
    QueueDepth {
        device_id: [u8; 16],
        queued: u64,
    },
}

/// What the accept slot is armed WITH.
///
/// `Expected` is the QR re-arm path: the host (or any surface) already holds
/// the peer's bundle, so the inbound hello's device id is checked against it
/// and the Noise prologue is built from it. Unchanged, and still the default.
///
/// `Open` is spec 3.3 Mode A. The QR flow is ASYMMETRIC -- only the JOINER
/// scans, so only the joiner ever holds the HOST's bundle, and the sanctioned
/// flow never gives the host the joiner's bundle. Requiring one made host-side
/// pairing unreachable by a real user, which is the C2 blocker. `Open` accepts
/// the first inbound pairing with no pre-known peer: the peer sends its
/// identity in-band, the same as the manual-code path, and it is authenticated
/// by the Noise XX handshake plus the key confirmation (spec 3.5).
///
/// TRUST SURFACE: on the open arm the host can no longer pre-empt an identity
/// substitution -- there is nothing to compare the in-band identity against.
/// What still holds: `pair()` runs `verify_static_binding` on the received
/// identity (so a forged `device_id` cannot claim a key it cannot sign for), the
/// Noise XX handshake authenticates the peer to THAT identity, spec 3.5 key
/// confirmation proves the peer holds the same session, and the SAS is derived
/// from a handshake hash bound to both static keys. What the user gains is the
/// SAS comparison; a user who does not compare it has accepted the peer's
/// self-declared identity. The bundle-matched path is the stronger one and is
/// preserved exactly.
///
/// Note the engine ALSO calls `verify_static_binding` on the in-band identity
/// before handing it to `pair`. That copy is DELIBERATELY REDUNDANT -- `pair`
/// performs the identical check as its first action -- and is kept only as
/// defence in depth at a trust boundary. It is not what makes the open arm
/// safe; removing it changes nothing, which is exactly why it is not mistaken
/// for the load-bearing check.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PendingArm {
    Expected(PairingBundle),
    Open,
}

/// `PendingArm` is `Clone` (the bundle is owned data) precisely so the accept
/// path can INSPECT the arm without consuming it. See `handle_inbound`.
#[derive(Debug, Clone)]
pub(crate) struct PendingPairing {
    arm: PendingArm,
    mode: PairMode,
    code: Option<String>,
}

/// How long a pairing code stays armed (R3).
pub const CODE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
/// How many handshakes a pairing code may start (R3).
pub const CODE_MAX_TRIES: u32 = 3;

/// A fresh six-digit pairing code. R4: the entropy lives here, in Rust.
pub fn new_pairing_code() -> String {
    format_code(rand::thread_rng().gen_range(0..1_000_000u32))
}

/// Six ASCII digits, leading zeros kept, so `007341` stays a string.
fn format_code(n: u32) -> String {
    format!("{:06}", n)
}

#[derive(Clone)]
struct ArmedCode {
    code: String,
    attempts: u32,
    expires_at: std::time::Instant,
    generation: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum CodeEnd {
    Expired,
    Exhausted,
    Cancelled,
}

/// One lock for the slot AND its end reason. A reader never sees the code gone
/// with no reason yet, and a late write cannot land after a re-arm.
#[derive(Default)]
pub(crate) struct CodeSlot {
    armed: Option<ArmedCode>,
    end: Option<CodeEnd>,
}

enum Reserve {
    Code { code: String, generation: u64 },
    Empty,
    Expired,
    Exhausted,
}

/// The ONE place an attempt is charged. It rechecks the TTL, because a peer can
/// stall in the identity read past the deadline.
fn reserve(slot: &mut CodeSlot, now: std::time::Instant) -> Reserve {
    let Some(a) = slot.armed.as_mut() else {
        return Reserve::Empty;
    };
    if now >= a.expires_at {
        slot.armed = None;
        slot.end = Some(CodeEnd::Expired);
        return Reserve::Expired;
    }
    if a.attempts >= CODE_MAX_TRIES {
        slot.armed = None;
        slot.end = Some(CodeEnd::Exhausted);
        return Reserve::Exhausted;
    }
    a.attempts += 1;
    Reserve::Code {
        code: a.code.clone(),
        generation: a.generation,
    }
}

/// After a FAILED handshake: clear the slot when this reservation used the last
/// try. It does nothing when the generation is stale.
fn settle_after_try(slot: &mut CodeSlot, generation: u64) {
    let current = slot.armed.as_ref().map(|a| a.generation) == Some(generation);
    if !current {
        return;
    }
    if slot.armed.as_ref().map(|a| a.attempts >= CODE_MAX_TRIES) == Some(true) {
        slot.armed = None;
        slot.end = Some(CodeEnd::Exhausted);
    }
}

/// R5: arm one code. The arm clears any earlier end reason.
fn arm_code_slot(slot: &mut CodeSlot, code: String, ttl: std::time::Duration, generation: u64) {
    slot.armed = Some(ArmedCode {
        code,
        attempts: 0,
        expires_at: std::time::Instant::now() + ttl,
        generation,
    });
    slot.end = None;
}

/// R5: arming the QR mode or cancelling clears the live code. The slot records
/// the cancel, so the host screen shows why the code is gone.
fn clear_code_slot(slot: &mut CodeSlot) {
    if slot.armed.take().is_some() {
        slot.end = Some(CodeEnd::Cancelled);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodePairingState {
    Idle,
    Armed,
    Expired,
    Exhausted,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodePairingStatus {
    pub state: CodePairingState,
    pub remaining_ms: u64,
    pub tries_left: u32,
}

/// Drop the live row of a device that left the network.
/// Only the live row goes. The stored pairing, the outbox, and the session stay.
async fn handle_lost(
    devices: &Mutex<HashMap<[u8; 16], DeviceInfo>>,
    tx: &broadcast::Sender<EngineEvent>,
    me: [u8; 16],
    id: [u8; 16],
) {
    if id == me {
        return;
    }
    if devices.lock().await.remove(&id).is_some() {
        let _ = tx.send(EngineEvent::DeviceLost(id));
    }
}

/// The address to dial for a peer. The live device map comes first, because it
/// holds the newest address. The stored address of a TRUSTED peer is the
/// fallback: a spurious mDNS "lost" event removes the live entry, and the send
/// would otherwise fail with "not discovered" for a peer that did not move.
async fn resolve_peer_addr(
    devices: &Mutex<HashMap<[u8; 16], DeviceInfo>>,
    db: &Db,
    peer: &[u8; 16],
) -> Result<SocketAddr> {
    if let Some(d) = devices.lock().await.get(peer) {
        return Ok(d.addr);
    }
    if let Some(addr) = db.peer_addr(peer)? {
        return Ok(addr);
    }
    Err(CoreError::Protocol(format!(
        "peer {} is not discovered",
        hex::encode(peer)
    )))
}

/// The send dial. Each call reads the device map again, so a dial after a
/// failure uses the newest discovered address. The dial has the
/// `SEND_CONNECT_DEADLINE`, and then runs the ONE initiator handshake
/// (`net::secure::open_secure`), which pins the stored static key of the peer.
/// A failed dial changes no pairing state.
fn tcp_connector(db: Arc<Db>, identity: Arc<Identity>, devices: SharedDevices) -> BoxConnect {
    Box::new(move |peer: [u8; 16]| {
        let db = db.clone();
        let identity = identity.clone();
        let devices = devices.clone();
        Box::pin(async move {
            let addr = resolve_peer_addr(&devices, &db, &peer).await?;
            let pairing = db
                .get_pairing(&peer)?
                .filter(|p| p.state == "trusted")
                .ok_or_else(|| CoreError::Protocol("peer is not paired".into()))?;
            let secret = zeroize::Zeroizing::new(identity.static_secret().to_bytes());
            let conn = dial_within_deadline(tcp::dial(addr)).await?;
            crate::net::secure::open_secure(
                conn,
                &secret,
                &pairing.static_dh_pub,
                identity.device_id(),
            )
            .await
        }) as BoxFutureConn
    })
}

/// Run one dial with the `SEND_CONNECT_DEADLINE`. Every dial uses the same
/// deadline (spec section 16).
async fn dial_within_deadline<C>(dial: impl std::future::Future<Output = Result<C>>) -> Result<C> {
    tokio::time::timeout(SEND_CONNECT_DEADLINE, dial)
        .await
        .map_err(|_| CoreError::Protocol("connect timed out".into()))?
}

/// Record a peer that mDNS found. Returns true when the peer was not in the
/// map before. A TRUSTED peer whose address changed also gets the new address
/// saved, because a peer picks a new port on every launch and the stored
/// address would otherwise stay the one from the day of pairing.
async fn note_found(
    db: &Db,
    devices: &Mutex<HashMap<[u8; 16], DeviceInfo>>,
    seeded: &Mutex<std::collections::HashSet<[u8; 16]>>,
    info: &DeviceInfo,
) -> bool {
    // The network says the peer is there, so it is no longer only a saved address.
    seeded.lock().await.remove(&info.device_id);
    let old = devices.lock().await.insert(info.device_id, info.clone());
    if info.paired && old.as_ref().map(|o| o.addr) != Some(info.addr) {
        // A failed write must not stop discovery. The live map has the address.
        let _ = db.set_peer_addr(&info.device_id, info.addr);
    }
    old.is_none()
}

/// The discovered-peer map, shared by name because `Engine` holds it and the
/// accept loop hands it to `handle_inbound`. R42d.
pub(crate) type SharedDevices = Arc<Mutex<HashMap<[u8; 16], DeviceInfo>>>;

/// The largest saved send plan: 1 MiB. A pick of 5000 Android photo-picker
/// URIs makes a plan of about 450 KB.
const SEND_PLAN_MAX_BYTES: usize = 1024 * 1024;
/// A peer can have at most this many saved plans at one time. So the list of
/// one peer holds at most 4 MiB.
const SEND_PLAN_MAX_PER_PEER: usize = 4;

fn send_plan_prefix(peer: &[u8; 16]) -> String {
    format!("sendplan:{}:", hex::encode(peer))
}

/// The settings key of a send plan. `share` must be 32 lower case hex
/// characters. The error does not hold the value.
fn send_plan_key(peer: &[u8; 16], share: &str) -> Result<String> {
    if share.len() != 32
        || !share
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(CoreError::Protocol("invalid share tag".into()));
    }
    Ok(format!("{}{share}", send_plan_prefix(peer)))
}

/// Remove every saved send plan of a peer. A failure is logged and does not
/// stop the revoke.
fn delete_send_plans_of(db: &Db, peer: &[u8; 16]) {
    let result = db
        .list_settings_with_prefix(&send_plan_prefix(peer))
        .and_then(|rows| rows.iter().try_for_each(|(key, _)| db.delete_setting(key)));
    if let Err(e) = result {
        tracing::warn!(
            peer = %short_id(peer),
            "send plan delete failed during revoke: {}",
            log_err(&e)
        );
    }
}

/// The protocol version that each trusted peer announced over mDNS. An
/// untrusted or revoked peer has no entry, and the sender then sends every
/// chunk. The send path reads it: a peer of version 101 or more gets the
/// resume wait.
pub(crate) type PeerVersions = Arc<std::sync::Mutex<HashMap<[u8; 16], u16>>>;

/// Record the version from an mDNS announce. The announce is not
/// authenticated, so only a device with a trusted pairing row gets an entry.
/// The map then holds one entry or less for each pairing.
fn note_announced_version(versions: &PeerVersions, peer: [u8; 16], version: u16, trusted: bool) {
    if !trusted {
        return;
    }
    if let Ok(mut map) = versions.lock() {
        map.insert(peer, version);
    }
}

/// Remove the version of a peer that is no longer paired.
fn forget_peer_version(versions: &PeerVersions, peer: &[u8; 16]) {
    if let Ok(mut map) = versions.lock() {
        map.remove(peer);
    }
}

/// The resume wait for a send to this peer.
fn resume_wait_for(versions: &PeerVersions, peer: &[u8; 16]) -> Option<std::time::Duration> {
    let version = versions.lock().ok().and_then(|v| v.get(peer).copied());
    crate::transfer::resume_wait(version)
}

pub struct Engine {
    local_addr: SocketAddr,
    tx: broadcast::Sender<EngineEvent>,
    devices: SharedDevices,
    browser: Arc<Browser>,
    accept_task: tokio::task::JoinHandle<()>,
    discovery_task: tokio::task::JoinHandle<()>,
    presence_task: tokio::task::JoinHandle<()>,
    announce_task: tokio::task::JoinHandle<()>,
    heartbeat_task: tokio::task::JoinHandle<()>,
    /// The sealed-beacon liveness state machine. Its own lock, because the
    /// presence receive loop, the heartbeat loop and observe_beacon all touch
    /// it and none of them holds another lock across the call.
    status: Arc<Mutex<crate::discovery::PresenceTracker>>,
    /// The peers the UI was last told are offline. A flap-absorbed return
    /// emits no `StatusChange`, so the engine re-announces online when the
    /// tracker says the peer is online but this set still holds the peer.
    announced_offline: Arc<tokio::sync::Mutex<std::collections::HashSet<[u8; 16]>>>,
    /// Peers that are in the live map ONLY because `start` seeded them from a
    /// saved address. A sighting on the network (note_found) removes the peer
    /// from this set. A revoke drops a seeded peer from the list, because
    /// nothing says it is there, and keeps a seen peer as a nearby device.
    seeded: Arc<tokio::sync::Mutex<std::collections::HashSet<[u8; 16]>>>,
    /// The RESOLVED name (base name plus any collision suffix). It changes at
    /// runtime -- set_display_name re-resolves and re-advertises -- so it and
    /// the mDNS Advertiser built from it are behind one lock, swapped together
    /// so a reader can never see a new name next to an advertiser still
    /// publishing the old one. The presence announce loop reads the resolved
    /// name here every tick, so a rename is published without a separate
    /// announce.
    profile: Arc<Mutex<Profile>>,
    /// Serialises `set_display_name` end to end.
    ///
    /// SEPARATE FROM `profile` on purpose. Holding the profile lock across the
    /// collision resolve stalled every `display_name()` and
    /// `pairing_bundle()` reader for up to ~1.3 s, which is a defect this
    /// module already paid for once. This lock is taken by renames only, so a
    /// reader is never behind a resolve -- it waits at most for the rename's
    /// own short critical section.
    ///
    /// Without it the save-first order R42a introduced is racy: the database
    /// write and the profile update are separate steps with a slow resolve in
    /// between, so two concurrent renames could write "alpha" then "beta" and
    /// publish them in the opposite order. The file and the advertisement would
    /// then disagree, and the next launch would advertise a name no peer has
    /// ever seen. crates/daak-core/tests/display_name_persist.rs pins it.
    rename_lock: tokio::sync::Mutex<()>,
    /// Serialises `send_files_tagged`, so one id gives one outbox row.
    tagged_send_lock: tokio::sync::Mutex<()>,
    identity: Arc<Identity>,
    db: Arc<Db>,
    staging: Arc<Staging>,
    /// The receive root the accept loop materialises inbound files under. Held
    /// here, not just in the accept closure, because the quarantine operations
    /// (`recheck_quarantined_item` / `delete_quarantined_item`) have to reach
    /// the SAME tree the receiver quarantined into -- `<out_dir>/quarantine` is
    /// derived from it, so a second copy of out_dir could name a different one.
    out_dir: PathBuf,
    outbox: Arc<OutboxWorker>,
    /// The bounded, in-process trace buffer. Phase 7 Task 8 records an outbox
    /// claim, success and failure here, and a dropped unauthenticated beacon.
    /// Nothing in `observability` opens a socket.
    observability: Arc<Observability>,
    /// Battery-saver switch. The engine keeps the flag for the platform API.
    /// The retry wait does not read it (spec section 2).
    battery_saver: Arc<std::sync::atomic::AtomicBool>,
    /// When set, a new pairing is stored `pending` and grants nothing until
    /// `confirm_pairing`. Off by default; the app bindings turn it on.
    confirm_required: Arc<std::sync::atomic::AtomicBool>,
    /// R-T11-3/R-T11-11: behind a Mutex because the Engine is only ever held by
    /// &self, and the per-row outbox drain drives sends through the same Arc.
    sessions: SharedSessions,
    /// The announced protocol version of each peer. See `PeerVersions`.
    peer_versions: PeerVersions,
    pending_pairing: Arc<Mutex<Option<PendingPairing>>>,
    /// R5: the one armed code, its attempts and its deadline, plus the reason
    /// the last arm ended. One lock covers both.
    code_slot: Arc<Mutex<CodeSlot>>,
    /// Bumped on every arm, so a late settle from an old reservation does
    /// nothing.
    code_generation: Arc<std::sync::atomic::AtomicU64>,
    /// The inbound pairing channel. It carries (sas, peer_device_id): the host
    /// needs the peer id to offer its own SAS confirmation, and the id is
    /// known here and nowhere later on this surface.
    pairing_rx: Mutex<mpsc::Receiver<(String, [u8; 16])>>,
}

pub(crate) struct Profile {
    /// The name the user last asked for, before collision resolution. A rename
    /// re-resolves from THIS, not from the current resolved name, or a device
    /// that booted as "daak-2" could never go back to "daak".
    base_name: String,
    resolved_name: String,
    advertiser: Advertiser,
    presence: Option<Arc<PresenceSocket>>,
    session_id: [u8; 16],
    presence_state: PresenceState,
}

/// Everything the "Held back" screen shows about one quarantined item.
///
/// A REPORT and not a verdict. The prototype's screen pairs "Fingerprint it
/// should have" with "Fingerprint it has" and leaves the comparison to the
/// person reading it, so both travel together and neither is decided here.
/// They are the REAL hashes: `expected` is the one the sender attested in the
/// manifest, `actual` was computed from the bytes on this disk just now.
///
/// `name`, `size` and `received_at` are Option/`None`-able because they are
/// read from what was actually persisted. `sender_name` is the peer's PAIRED
/// label -- the only name this device ever durably recorded for it. `None`
/// means "not recorded", and the UI must not fill it in: a device id prefix
/// dressed up as a display name is a fabricated fact on a security screen.
///
/// `sender_device_id` is present precisely because `sender_name` can be `None`:
/// it is the REAL id from the transfer row, so the UI can show an honest
/// "Device aabbccdd" when no paired label exists. That is an identifier, not an
/// invented name, and it is why the fallback is allowed where a name is not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuarantineReport {
    pub transfer_id: [u8; 16],
    pub item_index: u32,
    pub name: Option<String>,
    pub size: Option<u64>,
    pub sender_name: Option<String>,
    /// The sending peer's device id, from the transfer row. `None` only when
    /// the transfer row itself is gone, which `require_item` makes impossible.
    pub sender_device_id: Option<[u8; 16]>,
    pub received_at: Option<i64>,
    pub expected: [u8; 32],
    pub actual: [u8; 32],
    /// Where the bytes actually are, derived from out_dir rather than read back
    /// from the row, so a corrupt dest_path cannot redirect a reader.
    pub held_path: String,
}

/// Reset the backoff of the pending rows for a peer that came online. Then wake
/// the outbox drain for that peer. A failed reset is not fatal.
fn peer_came_online(db: &Db, outbox: &OutboxWorker, peer: &[u8; 16]) {
    let now = (crate::manifest::now_ms() / 1000) as i64;
    if let Err(e) = db.wake_outbox_for_peer(peer, now) {
        tracing::warn!(peer = %short_id(peer), "outbox backoff reset failed: {}", log_err(&e));
    }
    outbox.notify_peer_online(*peer);
}

impl Engine {
    /// The ONE place a pairing becomes real, on all four paths (the joiner's
    /// `pair_with` / `pair_with_code` and the host's QR / code branches in
    /// `handle_inbound`). The row is committed and THEN the event goes out, so
    /// no subscriber can read a pairing the database does not have -- the same
    /// ordering `record_inbox` + `InboxReceived` follows. A single function is
    /// the point: four call sites each emitting after their own upsert is four
    /// chances to forget one.
    #[tracing::instrument(
        name = "pairing_commit",
        skip_all,
        fields(peer = %short_id(&pairing.peer_device_id))
    )]
    async fn commit_pairing(
        db: &Db,
        pairing: &Pairing,
        tx: &broadcast::Sender<EngineEvent>,
        // R42d: the address the pairing connection used. Seeding the device map
        // here, in the ONE place a pairing becomes real, is what makes a paired
        // peer sendable. Both halves know a real address -- the joiner dialled
        // it, the host read it off the socket -- and both dropped it, so a send
        // queued right after pairing failed with "peer is not discovered" and
        // burned the whole retry budget (measured: 7 attempts on the desktop).
        //
        // `Option`: a pairing over a path with no usable address keeps the old
        // behaviour and waits for discovery. Never a guessed one.
        devices: Option<(&SharedDevices, SocketAddr)>,
        // The gate: a pending pairing grants nothing until the user confirms.
        confirm_required: bool,
    ) -> Result<()> {
        let mut stored = pairing.clone();
        if confirm_required {
            stored.state = "pending".into();
        }
        let pairing = &stored;
        db.upsert_pairing(pairing)?;
        // A new pairing replaces an undelivered unpair notice. Delivering the
        // old one later would unpair the new pairing.
        db.clear_unpair_notice(&pairing.peer_device_id)?;
        // A new pairing is a new relationship: the plans of an older one end here.
        delete_send_plans_of(db, &pairing.peer_device_id);
        if let Some((devices, addr)) = devices {
            // R42d: the device map is RAM and starts empty on every launch, so
            // a paired peer had no address after a restart and every send failed
            // with "peer is not discovered" until the next mDNS announce. This
            // writes the proven address to the devices row, which is where
            // `Engine::start` reads it back. Saved BEFORE the map update so a
            // failed write cannot leave a live address with no durable copy.
            db.set_peer_addr(&pairing.peer_device_id, addr)?;
            let mut map = devices.lock().await;
            // R42d: REPLACE, not insert-if-absent. A pairing connection is a
            // completed handshake on a socket that just worked; an mDNS
            // announce is a datagram that may be minutes old and may name an
            // address the peer has since left. `or_insert_with` kept the stale
            // announce, so a send queued right after pairing went to the wrong
            // peer. Same rule as `note_peer`.
            //
            // The name is only seeded on insert. An existing entry keeps its
            // name: pairing does not learn a better name than the one already
            // resolved, and renaming a peer from a hex device id would lose
            // the resolved name.
            match map.entry(pairing.peer_device_id) {
                std::collections::hash_map::Entry::Occupied(mut e) => {
                    e.get_mut().addr = addr;
                    // R42g: a peer that mDNS had already inserted becomes
                    // paired the moment the handshake completes, or the UI
                    // keeps offering Pair for a device it just trusted.
                    e.get_mut().paired = !confirm_required;
                }
                std::collections::hash_map::Entry::Vacant(e) => {
                    // R73: seed the name the pairing bundle carried, not the
                    // hex id. A QR pairing learns the peer's advertised
                    // display name before any mDNS announce, so a peer whose
                    // discovery never resolves is named correctly at once. An
                    // empty label (a code pairing, which carries no name)
                    // keeps the hex fallback, matching `Engine::start`.
                    let name = pairing
                        .label
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| hex::encode(pairing.peer_device_id));
                    e.insert(DeviceInfo {
                        device_id: pairing.peer_device_id,
                        name,
                        addr,
                        paired: !confirm_required,
                    });
                }
            }
        }
        // A pending pairing is not done. `confirm_pairing` says so later.
        if !confirm_required {
            let _ = tx.send(EngineEvent::PairingDone {
                device_id: pairing.peer_device_id,
            });
        }
        Ok(())
    }

    /// R42e: after the handshake, a joiner tells the host the address to dial.
    /// Sent AFTER `pairing::pair`, so an older host that never reads a second
    /// control frame is unaffected: it closes the connection and the frame is
    /// never noticed. `host_lan_addr` is the same resolver the FFI uses for
    /// the QR bundle, so both halves name one address for one device.
    async fn send_listen_addr(
        conn: &mut Connection<tokio::net::TcpStream>,
        bound: SocketAddr,
        name: &str,
    ) {
        // The address is optional. A device with no LAN interface still sends
        // its display name, because the peer needs the name to label it. The
        // peer keeps discovery as the address source when the address is absent.
        let announce = listen_addr_frame(crate::discovery::host_lan_addr(bound.port()), name);
        if let Ok(body) = announce.to_cbor() {
            let _ = conn.send(0, RecordType::Control, Bytes::from(body)).await;
        }
    }

    /// R42e: the host reads the joiner's dialable address. Bounded, because a
    /// joiner that never sends one (an older build) must not stall the host:
    /// no bytes within the window means `None`, and the host falls back to
    /// discovery exactly as it did before this frame existed.
    async fn read_listen_addr(conn: &mut Connection<tokio::net::TcpStream>) -> Option<ListenAddr> {
        let frame = match tokio::time::timeout(std::time::Duration::from_secs(2), conn.recv()).await
        {
            Ok(Ok(Some(f))) => f,
            _ => return None,
        };
        if frame.kind != RecordType::Control {
            return None;
        }
        ListenAddr::from_cbor(&frame.body).ok()
    }

    /// Restore a consistent state after a restart.
    ///
    /// The caller runs this before it accepts IPC clients or network peers. A
    /// process that stops in the middle of a transfer leaves in-flight rows.
    /// This call moves each row back to a workable state. See
    /// `Db::reconcile_on_startup` for the exact rows.
    pub fn recover_after_restart(&self) -> Result<crate::store::reconcile::ReconcileReport> {
        let report = self.db.reconcile_on_startup()?;
        tracing::info!(
            transfers = report.transfers_reset,
            items = report.items_reset,
            outbox = report.outbox_reset,
            "startup reconciliation complete"
        );
        Ok(report)
    }

    pub async fn start(cfg: EngineConfig) -> Result<Self> {
        let (tx, _rx) = broadcast::channel(256);
        let devices = Arc::new(Mutex::new(HashMap::<[u8; 16], DeviceInfo>::new()));
        // R42d: seed the map from the database, because it starts empty here.
        // Every address below was proved by a completed pairing handshake and
        // written to the devices row by `commit_pairing`, so a peer whose mDNS
        // does not reach us is still dialable on this launch. This runs before
        // the accept loop and the outbox worker, so a queued row finds the peer
        // on its first attempt instead of waiting for an announce.
        //
        // A read failure is logged, not fatal: a corrupt row must not stop the
        // app from launching. Discovery still populates the map in that case.
        let seeded: Arc<tokio::sync::Mutex<std::collections::HashSet<[u8; 16]>>> =
            Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new()));
        match cfg.db.paired_addrs() {
            Ok(peers) => {
                let mut map = devices.lock().await;
                let mut seeded_ids = seeded.lock().await;
                for (id, name, addr) in peers {
                    seeded_ids.insert(id);
                    map.insert(
                        id,
                        DeviceInfo {
                            device_id: id,
                            // An empty label came from a code pairing, which
                            // learns no name. Fall back to the hex id so the
                            // UI never renders a blank row.
                            name: if name.trim().is_empty() {
                                hex::encode(id)
                            } else {
                                name
                            },
                            addr,
                            // Seeded from `paired_addrs`, so this IS a pairing.
                            paired: true,
                        },
                    );
                }
            }
            Err(e) => tracing::warn!("paired device addresses unreadable: {e}"),
        }
        let mut session_id = [0u8; 16];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut session_id);

        let identity = Arc::new(cfg.identity);
        let device_id = identity.device_id();
        let db = cfg.db;
        // A name the user set is the user's intent, so it outranks the
        // caller's argument. Every shipped entry point passes the SAME literal
        // (DaemonClient.ts and InProcess.ts both send "daak"), so without
        // this read every launch silently reverted a rename.
        //
        // The stored value is the BASE name, never the resolved one: a
        // resolved name carries a LAN-collision suffix, and a device that
        // booted as "daak-2" must still be able to go back to "daak".
        //
        // A read failure is NOT fatal. The engine must still start with the
        // name it was handed, which is the pre-existing behaviour, so a
        // corrupt settings row degrades to a rename that does not survive
        // rather than to an app that will not launch.
        let base_name = match db.get_setting(DISPLAY_NAME_KEY) {
            Ok(Some(v)) => match String::from_utf8(v) {
                Ok(s) if !s.trim().is_empty() => s,
                Ok(_) => {
                    tracing::warn!("stored display name is blank, using the given name");
                    cfg.display_name.clone()
                }
                Err(e) => {
                    tracing::warn!("stored display name is not utf-8, using the given name: {e}");
                    cfg.display_name.clone()
                }
            },
            Ok(None) => cfg.display_name.clone(),
            Err(e) => {
                tracing::warn!("stored display name unreadable, using the given name: {e}");
                cfg.display_name.clone()
            }
        };
        let out_dir = cfg.out_dir.clone();

        // Crash recovery: a previous run may have died mid-send or mid-receive.
        // Reconciliation runs BEFORE the accept loop and the outbox worker are
        // spawned, so nothing can claim a row that is about to be re-queued.
        // The Engine does not exist yet here, so this calls the Db method that
        // `recover_after_restart` also calls. A failed recovery is logged, not
        // fatal -- the engine must still start.
        match db.reconcile_on_startup() {
            Ok(r) => tracing::info!(
                transfers = r.transfers_reset,
                items = r.items_reset,
                outbox = r.outbox_reset,
                "startup reconciliation complete"
            ),
            Err(e) => tracing::warn!("startup reconciliation failed: {e}"),
        }

        let (listener, local_addr) = tcp::bind(cfg.listen_addr).await?;
        let (advertiser, display_name) = crate::discovery::start_resolving_off_runtime(
            base_name.clone(),
            local_addr.port(),
            device_id,
            // Every shipped entry point binds a WILDCARD, and tcp::bind reports
            // that wildcard back. Publishing it verbatim writes 0.0.0.0:<port>
            // into the A record, which a browsing peer resolves and refuses as
            // non-local. The auto form is worse: it publishes EVERY interface
            // address, so a peer with a VPN connected dials the tunnel.
            // advertise_bind_ip resolves the ONE LAN address for a wildcard.
            advertise_bind_ip(local_addr),
        )
        .await?;
        let browser = Arc::new(Browser::start()?);
        let presence = match PresenceSocket::bind().await {
            Ok(p) => Some(Arc::new(p)),
            Err(e) => {
                tracing::warn!("presence socket unavailable: {}", log_err(&e));
                None
            }
        };

        let (pairing_tx, pairing_rx) = mpsc::channel(8);
        let pending_pairing = Arc::new(Mutex::new(None));
        let code_slot = Arc::new(Mutex::new(CodeSlot::default()));
        let code_generation = Arc::new(std::sync::atomic::AtomicU64::new(0));

        let staging = {
            let dir = out_dir.join("staging");
            std::fs::create_dir_all(&dir)?;
            Arc::new(Staging::new(dir))
        };
        // Spec 7.1: a crash can leave staged files with no live outbox row.
        // A failed sweep is logged, not fatal, like reconciliation above.
        match db
            .live_outbox_payload_ids()
            .and_then(|ids| staging.sweep_orphans(&ids.into_iter().collect()))
        {
            Ok(n) => tracing::info!(removed = n, "startup staging sweep complete"),
            Err(e) => tracing::warn!("startup staging sweep failed: {}", log_err(&e)),
        }
        // The accept loop needs the RESOLVED name to answer a pairing, and a
        // rename takes this same lock, so hand the loop a shared handle rather
        // than the frozen startup copy. Built HERE (before the accept task) so
        // the loop can hold it; the advertiser and the presence socket move
        // into it and out of the locals below.
        let presence_rx = presence.clone();
        let profile = Arc::new(Mutex::new(Profile {
            base_name,
            resolved_name: display_name.clone(),
            advertiser,
            presence,
            session_id,
            presence_state: PresenceState::Online,
        }));
        // R-T11-3: the registry owns dialling. See `tcp_connector`.
        let peer_versions: PeerVersions = Arc::default();
        let sessions: SharedSessions = Arc::new(Mutex::new(SessionRegistry::new(
            SESSION_IDLE_TIMEOUT,
            tcp_connector(db.clone(), identity.clone(), devices.clone()),
        )));
        let battery_saver = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let confirm_required = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // The bounded local trace buffer. Created before the outbox so the
        // drain closure and the presence loop share ONE instance, which is the
        // same instance stored on the Engine below.
        let observability = Arc::new(Observability::default());
        let outbox = Arc::new({
            let drain_db = db.clone();
            let drain_staging = staging.clone();
            let drain_sessions = sessions.clone();
            let drain_tx = tx.clone();
            let drain_obs = observability.clone();
            let drain_versions = peer_versions.clone();
            // Battery saver does not change the retry wait (spec section 2).
            OutboxWorker::spawn_with_policy(db.clone(), DrainPolicy::default(), move |row, wake| {
                // The worker calls this closure only for the caller that won
                // the pending->sending claim. A retry runs every 2 s, so this
                // line is written for the first claim of a row and then at
                // most once per 30 s.
                if retry_log_due(row.attempts) {
                    drain_obs.record(TraceLine {
                        at_ms: crate::manifest::now_ms(),
                        level: "INFO".into(),
                        target: "outbox".into(),
                        message: format!(
                            "drain claim {} for peer {}",
                            hex::encode(row.id),
                            hex::encode(row.peer_device_id)
                        ),
                    });
                }
                let ctx = DrainCtx {
                    db: drain_db.clone(),
                    staging: drain_staging.clone(),
                    tx: drain_tx.clone(),
                    sessions: drain_sessions.clone(),
                    wake,
                    observability: drain_obs.clone(),
                    peer_versions: drain_versions.clone(),
                };
                // ponytail: per-row drain tasks are intentionally untracked (a JoinSet
                // here costs more than it buys); a crash mid-drain is recovered at
                // startup by Task 7's reset_inflight_outbox().
                // `.instrument`, not an entered guard: the span must follow
                // the task across each `.await`, or it records the wrong time.
                let span = tracing::info_span!(
                    "outbox_drain",
                    peer = %short_id(&row.peer_device_id),
                    payload = %short_id(&row.payload_id),
                    bytes = row.total_bytes
                );
                tokio::spawn(drain_outbox_row(ctx, row).instrument(span));
            })
        });

        let accept_task = {
            let identity = identity.clone();
            let db = db.clone();
            let profile = profile.clone();
            // R42d: a completed pairing seeds this map with the address the
            // connection used, so the accept task needs a handle on it.
            let accept_devices = devices.clone();
            let accept_versions = peer_versions.clone();
            let accept_confirm = confirm_required.clone();
            let out_dir = out_dir.clone();
            let pending_pairing = pending_pairing.clone();
            let code_slot = code_slot.clone();
            let pairing_tx = pairing_tx.clone();
            let tx = tx.clone();
            tokio::spawn(async move {
                // JoinSet aborts any in-flight receivers when it is dropped, and the
                // accept task's locals are dropped when shutdown aborts this task, so
                // shutdown also stops in-flight handle_inbound calls.
                let mut set = tokio::task::JoinSet::new();
                loop {
                    let (mut conn, peer) = match tcp::accept(&listener).await {
                        Ok(v) => v,
                        Err(e) => {
                            if accept_error_is_fatal(&e) {
                                tracing::warn!("accept failed, stopping listener: {}", log_err(&e));
                                break;
                            }
                            tracing::warn!("rejected connection: {}", log_err(&e));
                            continue;
                        }
                    };
                    let identity = identity.clone();
                    let db = db.clone();
                    let out_dir = out_dir.clone();
                    let pending_pairing = pending_pairing.clone();
                    let code_slot = code_slot.clone();
                    let pairing_tx = pairing_tx.clone();
                    let tx = tx.clone();
                    let profile = profile.clone();
                    let devices = accept_devices.clone();
                    let peer_versions = accept_versions.clone();
                    let confirm_required =
                        accept_confirm.load(std::sync::atomic::Ordering::Relaxed);
                    set.spawn(async move {
                        if let Err(e) = Self::handle_inbound(
                            &identity,
                            &db,
                            &out_dir,
                            &profile,
                            &pending_pairing,
                            &code_slot,
                            &pairing_tx,
                            &tx,
                            &devices,
                            &peer_versions,
                            confirm_required,
                            &mut conn,
                            local_addr,
                            peer,
                        )
                        .await
                        {
                            tracing::warn!("inbound connection failed: {}", log_err(&e));
                        }
                    });
                    while set.try_join_next().is_some() {}
                }
            })
        };

        let discovery_task = {
            let tx = tx.clone();
            let devices = devices.clone();
            let browser = browser.clone();
            // R42g: the browser task needs the store to tell a discovered peer
            // from a paired one, and the engine still needs `db` below. A clone
            // of the Arc, exactly as the accept loop above does.
            let db = db.clone();
            let seeded = seeded.clone();
            let me = device_id;
            let outbox = outbox.clone();
            let identity = identity.clone();
            let peer_versions = peer_versions.clone();
            tokio::spawn(async move {
                while let Some(event) = browser.recv().await {
                    let PeerAnnounce {
                        device_id,
                        name,
                        addr,
                        proto_version,
                        ..
                    } = match event {
                        DiscoveryEvent::Found(announce) => announce,
                        DiscoveryEvent::Lost(id) => {
                            handle_lost(&devices, &tx, me, id).await;
                            continue;
                        }
                    };
                    if device_id == me {
                        continue;
                    }
                    if let Err(e) = ensure_proto_compatible(proto_version) {
                        // No display name in the log. The short id names the peer.
                        tracing::warn!(
                            peer = %short_id(&device_id),
                            "peer at {addr} advertises incompatible proto version {proto_version}: {e}"
                        );
                        // The warn! above is for the operator; this is for the
                        // UI. Without it the peer is silently absent from the
                        // device list and the user sees an empty screen with
                        // no explanation, which is indistinguishable from
                        // "nobody is home".
                        let _ = tx.send(EngineEvent::IncompatiblePeer {
                            peer_device_id: device_id,
                            peer_name: name.clone(),
                            peer_version: proto_version,
                            our_version: crate::discovery::mdns::PROTO_VERSION,
                        });
                        continue;
                    }
                    // R42g: an announce is DISCOVERY, not trust. A peer
                    // seen only over mDNS stays unpaired until a pairing
                    // row exists, and the UI offers Pair for it.
                    let paired = db.is_trusted(&device_id);
                    note_announced_version(&peer_versions, device_id, proto_version, paired);
                    let info = DeviceInfo {
                        device_id,
                        name,
                        addr,
                        paired,
                    };
                    // `start` seeds a paired peer into `seeded` and `devices`.
                    // Then `note_found` returns false for that peer. A seeded
                    // peer that announces is still a peer that came online.
                    // Read `seeded` before `note_found` removes the peer.
                    let was_seeded = seeded.lock().await.contains(&device_id);
                    let is_new = note_found(&db, &devices, &seeded, &info).await;
                    if is_new {
                        let _ = tx.send(EngineEvent::DeviceFound(info));
                    }
                    if is_new || was_seeded {
                        peer_came_online(&db, &outbox, &device_id);
                    }
                    // Wake on EVERY announce, not just the first: a peer that
                    // dropped off the map and reappeared is exactly the
                    // reconnect case the outbox drain exists for.
                    outbox.notify_peer_online(device_id);
                    Self::deliver_pending_unpair(&db, &identity, device_id, addr);
                }
            })
        };

        let status = Arc::new(Mutex::new(crate::discovery::PresenceTracker::default()));
        let announced_offline: Arc<tokio::sync::Mutex<std::collections::HashSet<[u8; 16]>>> =
            Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new()));

        // Sealed-beacon receive loop. A beacon is opened with the pairing key
        // derived from BOTH static keys, so an unpaired or spoofed beacon is
        // dropped before it can reach the tracker. The online case still wakes
        // the outbox drain, exactly as the Phase 1 plaintext loop did; without
        // it a queued send would wait for the next mDNS announce.
        let presence_task = {
            let tx = tx.clone();
            let me = device_id;
            let outbox = outbox.clone();
            let status = status.clone();
            let announced_offline = announced_offline.clone();
            let identity = identity.clone();
            let db = db.clone();
            let obs = observability.clone();
            match presence_rx.clone() {
                Some(presence) => tokio::spawn(async move {
                    while let Ok((_from, raw)) = presence.recv_raw().await {
                        let Ok(beacon) = SealedBeacon::from_cbor(&raw) else {
                            continue;
                        };
                        let Some(pairing) = db.get_pairing(&beacon.device_id).ok().flatten() else {
                            continue;
                        };
                        if pairing.state != "trusted" {
                            continue;
                        }
                        let key = pairing_presence_key(
                            &identity.static_secret().to_bytes(),
                            &pairing.static_dh_pub,
                        );
                        let Ok(p) = beacon.open(&key) else {
                            obs.record(TraceLine {
                                at_ms: crate::manifest::now_ms(),
                                level: "WARN".into(),
                                target: "presence".into(),
                                message: format!(
                                    "dropped an unauthenticated beacon from {}",
                                    hex::encode(beacon.device_id)
                                ),
                            });
                            tracing::warn!(
                                peer = %short_id(&beacon.device_id),
                                "dropped an unauthenticated presence beacon"
                            );
                            continue;
                        };
                        if p.device_id == me {
                            continue;
                        }
                        if p.state == PresenceState::Online {
                            outbox.notify_peer_online(p.device_id);
                        }
                        let now = crate::manifest::now_ms();
                        let (change, declared_changed) =
                            status.lock().await.observe_session_declared(
                                p.device_id,
                                beacon.session_id,
                                beacon.seq,
                                now,
                                p.state,
                            );
                        // A declared Offline stores the value and emits no
                        // event. The heartbeat then reports the peer offline.
                        if declared_changed && p.state != PresenceState::Offline {
                            let _ = tx.send(EngineEvent::PeerPresence {
                                device_id: p.device_id,
                                state: p.state,
                            });
                        }
                        if let Some(c) = change {
                            announce_device_state(
                                &tx,
                                &announced_offline,
                                c.device_id,
                                c.state == Liveness::Online,
                            )
                            .await;
                            if c.state == Liveness::Online {
                                peer_came_online(&db, &outbox, &c.device_id);
                            }
                            let queued = db.count_outbox_for_peer(&c.device_id).unwrap_or(0);
                            let _ = tx.send(EngineEvent::QueueDepth {
                                device_id: c.device_id,
                                queued,
                            });
                        }
                        // A return inside the flap window emits no change, so
                        // the card stays offline while the tracker is online.
                        // Re-announce online when the tracker says so.
                        if status.lock().await.is_online(&p.device_id)
                            && announced_offline.lock().await.contains(&p.device_id)
                        {
                            announce_device_state(&tx, &announced_offline, p.device_id, true).await;
                        }
                    }
                }),
                None => tokio::spawn(async {}),
            }
        };

        // Announce loop: the SINGLE sender of presence, one sealed beacon per
        // trusted pairing per interval. The profile lock is read every tick, so
        // a rename or a `set_presence` reaches peers within one interval (D10)
        // and a peer paired later is reached without a restart (D11). The same
        // seq goes to every peer, which is fine because each peer has its own
        // replay window.
        let announce_task = {
            let profile = profile.clone();
            let db = db.clone();
            let identity = identity.clone();
            let me = device_id;
            tokio::spawn(async move {
                let mut seq = 0u64;
                let mut tick = tokio::time::interval(std::time::Duration::from_millis(
                    crate::discovery::BEACON_INTERVAL_MS,
                ));
                loop {
                    tick.tick().await;
                    seq += 1;
                    let (payload, sock) = {
                        let p = profile.lock().await;
                        (
                            presence_payload_from(&*p, me, seq, crate::manifest::now_ms()),
                            p.presence.clone(),
                        )
                    };
                    let Some(sock) = sock else {
                        continue;
                    };
                    let pairings = db.list_pairings().unwrap_or_default();
                    for pairing in pairings.iter().filter(|p| p.state == "trusted") {
                        let key = pairing_presence_key(
                            &identity.static_secret().to_bytes(),
                            &pairing.static_dh_pub,
                        );
                        if let Ok(b) = SealedBeacon::seal(&payload, &key, seq) {
                            if let Ok(bytes) = b.to_cbor() {
                                let _ = sock.announce_raw(&bytes).await;
                            }
                        }
                    }
                }
            })
        };

        // Heartbeat loop: declare a peer offline when its last beacon is older
        // than the timeout, and publish each transition.
        let heartbeat_task = {
            let tx = tx.clone();
            let status = status.clone();
            let announced_offline = announced_offline.clone();
            let db = db.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(std::time::Duration::from_millis(
                    crate::discovery::BEACON_INTERVAL_MS,
                ));
                loop {
                    tick.tick().await;
                    let now = crate::manifest::now_ms();
                    for c in status.lock().await.tick(now) {
                        announce_device_state(
                            &tx,
                            &announced_offline,
                            c.device_id,
                            c.state == Liveness::Online,
                        )
                        .await;
                        let queued = db.count_outbox_for_peer(&c.device_id).unwrap_or(0);
                        let _ = tx.send(EngineEvent::QueueDepth {
                            device_id: c.device_id,
                            queued,
                        });
                    }
                }
            })
        };

        Ok(Self {
            local_addr,
            tx,
            devices,
            profile,
            rename_lock: Mutex::new(()),
            tagged_send_lock: Mutex::new(()),
            browser,
            accept_task,
            discovery_task,
            presence_task,
            announce_task,
            heartbeat_task,
            status,
            announced_offline,
            seeded,
            identity,
            db,
            staging,
            out_dir,
            outbox,
            observability,
            battery_saver,
            confirm_required,
            sessions,
            peer_versions,
            pending_pairing,
            code_slot,
            code_generation,
            pairing_rx: Mutex::new(pairing_rx),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn events(&self) -> broadcast::Receiver<EngineEvent> {
        self.tx.subscribe()
    }

    /// The bounded, in-process trace buffer. Nothing here opens a socket. The
    /// debug bundle (spec section 7.3) reads `snapshot()` and writes it to a
    /// local file the user chooses.
    pub fn observability(&self) -> Arc<Observability> {
        self.observability.clone()
    }

    /// Verify a sealed beacon against the pinned pairing, then advance the
    /// liveness state machine. Returns the transition, if the beacon caused one.
    ///
    /// An unpaired, revoked or spoofed sender is ignored, never a panic: a
    /// beacon from an unknown device is the expected case on a busy LAN.
    pub async fn observe_beacon(
        &self,
        b: &SealedBeacon,
        now_ms: u64,
    ) -> Result<Option<StatusChange>> {
        let pairing = self
            .db
            .get_pairing(&b.device_id)?
            .filter(|p| p.state == "trusted");
        let Some(pairing) = pairing else {
            return Ok(None);
        };
        let key = pairing_presence_key(
            &self.identity.static_secret().to_bytes(),
            &pairing.static_dh_pub,
        );
        let p = b.open(&key)?;
        let (change, declared_changed) = self.status.lock().await.observe_session_declared(
            p.device_id,
            b.session_id,
            b.seq,
            now_ms,
            p.state,
        );
        if declared_changed && p.state != PresenceState::Offline {
            let _ = self.tx.send(EngineEvent::PeerPresence {
                device_id: p.device_id,
                state: p.state,
            });
        }
        if let Some(c) = &change {
            self.announce_device_state(c.device_id, c.state == Liveness::Online)
                .await;
            self.emit_queue_depth(c.device_id);
            // A peer that just came online drains its own due rows on the spot,
            // instead of waiting for the next poll tick and its backoff.
            if c.state == Liveness::Online {
                peer_came_online(&self.db, &self.outbox, &p.device_id);
            }
        }
        // A return inside the flap window emits no change, so re-announce
        // online when the tracker says the peer is online but the UI was told
        // offline.
        if self.status.lock().await.is_online(&p.device_id)
            && self.announced_offline.lock().await.contains(&p.device_id)
        {
            self.announce_device_state(p.device_id, true).await;
        }
        Ok(change)
    }

    /// Heartbeat tick. Emits a DeviceState event for each peer that timed out.
    pub async fn heartbeat(&self, now_ms: u64) -> Vec<StatusChange> {
        let changes = self.status.lock().await.tick(now_ms);
        for c in &changes {
            self.announce_device_state(c.device_id, c.state == Liveness::Online)
                .await;
            self.emit_queue_depth(c.device_id);
        }
        changes
    }

    /// Send one liveness event and record what the UI was told.
    async fn announce_device_state(&self, peer: [u8; 16], online: bool) {
        announce_device_state(&self.tx, &self.announced_offline, peer, online).await;
    }

    /// Publish the unsent outbox count for one peer, so the UI can show it.
    fn emit_queue_depth(&self, device_id: [u8; 16]) {
        if let Ok(queued) = self.db.count_outbox_for_peer(&device_id) {
            let _ = self.tx.send(EngineEvent::QueueDepth { device_id, queued });
        }
    }

    pub async fn devices(&self) -> Vec<DeviceInfo> {
        self.devices.lock().await.values().cloned().collect()
    }
    /// The device list the UI shows: the live map plus each trusted pairing
    /// that is not in it.
    ///
    /// Trust comes from the pairings table. The paired flag of a live entry
    /// is a cache that note_peer does not refresh, so it is not read here. A
    /// pending pairing (not yet confirmed) and a revoked one are NOT paired:
    /// a live entry for them reads paired false with no presence, and one
    /// without a live entry is not listed.
    ///
    /// For a paired peer, presence is Offline when the tracker says it is not
    /// on the network, else what the peer declared (Online when it declared
    /// nothing).
    pub async fn peer_views(&self) -> Result<Vec<PeerView>> {
        let pairings = self.db.list_pairings()?;
        let trusted = |id: &[u8; 16]| {
            pairings
                .iter()
                .find(|p| &p.peer_device_id == id && p.state == "trusted")
        };
        let live = self.devices().await;
        let status = self.status.lock().await;
        let presence_of = |id: &[u8; 16]| {
            if status.is_online(id) {
                status.declared(id).unwrap_or(PresenceState::Online)
            } else {
                PresenceState::Offline
            }
        };
        let mut out: Vec<PeerView> = Vec::new();
        for d in &live {
            out.push(match trusted(&d.device_id) {
                // A live entry seeded at start-up carries the hex id as its
                // name when the label is empty. The UI must not show an
                // invented name, so a paired peer takes its name from the
                // pairing label only.
                Some(p) => PeerView {
                    device_id: d.device_id,
                    name: p.label.clone().unwrap_or_default(),
                    addr: Some(d.addr),
                    paired: true,
                    presence: Some(presence_of(&d.device_id)),
                },
                None => PeerView {
                    device_id: d.device_id,
                    name: d.name.clone(),
                    addr: Some(d.addr),
                    paired: false,
                    presence: None,
                },
            });
        }
        for p in pairings.iter().filter(|p| p.state == "trusted") {
            if out.iter().any(|v| v.device_id == p.peer_device_id) {
                continue;
            }
            out.push(PeerView {
                device_id: p.peer_device_id,
                name: p.label.clone().unwrap_or_default(),
                addr: None,
                paired: true,
                presence: Some(presence_of(&p.peer_device_id)),
            });
        }
        Ok(out)
    }

    /// Turn the confirmation gate on or off. On: a new pairing stays `pending`
    /// and grants nothing until [`Engine::confirm_pairing`].
    pub fn set_pairing_confirmation_required(&self, on: bool) {
        self.confirm_required
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// The user compared the SAS and it matched. A pending pairing becomes
    /// trusted, the peer reads as paired, and `PairingDone` fires. Reject uses
    /// [`Engine::revoke_pairing`].
    pub async fn confirm_pairing(&self, peer: [u8; 16]) -> Result<()> {
        if !self.db.trust_pending_pairing(&peer)? {
            return Err(CoreError::Protocol("no pending pairing to confirm".into()));
        }
        if let Some(d) = self.devices.lock().await.get_mut(&peer) {
            d.paired = true;
        }
        let _ = self.tx.send(EngineEvent::PairingDone { device_id: peer });
        Ok(())
    }

    /// Revoke a pairing because the peer said it unpaired us. The accept task
    /// holds no sessions or staging handle, so this does the durable part: the
    /// row, the peer's queued rows, the device map, and the events. Staged files
    /// of the purged rows are orphans that the next start sweeps.
    async fn revoke_remote(
        db: &Db,
        devices: &SharedDevices,
        versions: &PeerVersions,
        tx: &broadcast::Sender<EngineEvent>,
        peer: [u8; 16],
    ) -> Result<()> {
        db.revoke_pairing(&peer)?;
        forget_peer_version(versions, &peer);
        delete_send_plans_of(db, &peer);
        db.delete_outbox_for_peer(&peer)?;
        db.cancel_outbound_transfers_for_peer(&peer)?;
        // The peer just connected to us, so it is on the network. It stays in the
        // list as a nearby device that is not paired, so the user can pair it
        // again. Removing it would hide a device that is still there.
        if let Some(d) = devices.lock().await.get_mut(&peer) {
            d.paired = false;
        }
        let _ = tx.send(EngineEvent::PairingRevoked(peer));
        tracing::info!(peer = %short_id(&peer), "pairing revoked by the peer");
        Ok(())
    }

    /// Tell a peer that this device is unpairing it. Best effort: the local
    /// revoke must finish whether or not the peer is reachable. Returns true
    /// when the peer received the notice.
    async fn notify_unpaired(&self, peer: [u8; 16]) -> bool {
        let Some(addr) = self.devices.lock().await.get(&peer).map(|d| d.addr) else {
            return false;
        };
        Self::send_unpair_notice(&self.identity, &self.db, peer, addr, false).await
    }

    /// Dial `addr`, open the secure session, and send one `Unpair` control
    /// frame. The session pins the stored static key, so only the paired device
    /// can receive it. A live pairing is required, or a revoked one when a
    /// pending notice is being delivered. Every failure is logged.
    async fn send_unpair_notice(
        identity: &Identity,
        db: &Db,
        peer: [u8; 16],
        addr: SocketAddr,
        allow_revoked: bool,
    ) -> bool {
        let Ok(Some(pairing)) = db.get_pairing(&peer) else {
            return false;
        };
        let state_ok = pairing.state == "trusted" || (allow_revoked && pairing.state == "revoked");
        if !state_ok {
            return false;
        }
        let secret = zeroize::Zeroizing::new(identity.static_secret().to_bytes());
        let device_id = identity.device_id();
        let send = async {
            let conn = tcp::dial(addr).await?;
            let mut secure =
                crate::net::secure::open_secure(conn, &secret, &pairing.static_dh_pub, device_id)
                    .await?;
            let body = crate::control::ControlMsg::Unpair.to_cbor()?;
            crate::net::FrameTransport::send(&mut secure, 0, RecordType::Control, Bytes::from(body))
                .await
        };
        match tokio::time::timeout(std::time::Duration::from_secs(3), send).await {
            Ok(Ok(())) => true,
            Ok(Err(e)) => {
                tracing::warn!(peer = %short_id(&peer), "unpair notice failed: {}", log_err(&e));
                false
            }
            Err(_) => {
                tracing::warn!(peer = %short_id(&peer), "unpair notice timed out");
                false
            }
        }
    }

    /// The peer is reachable again. If an unpair notice is waiting for it,
    /// deliver it in the background and clear it on success.
    fn deliver_pending_unpair(
        db: &Arc<Db>,
        identity: &Arc<Identity>,
        peer: [u8; 16],
        addr: SocketAddr,
    ) {
        if !db.has_unpair_notice(&peer) {
            return;
        }
        let (db, identity) = (db.clone(), identity.clone());
        tokio::spawn(async move {
            if Self::send_unpair_notice(&identity, &db, peer, addr, true).await {
                let _ = db.clear_unpair_notice(&peer);
            }
        });
    }

    /// Unpair one peer from THIS device.
    ///
    /// Local trust: nothing is negotiated with the peer, so either side may
    /// revoke without the other's consent. The row is marked `revoked` (see
    /// `Db::revoke_pairing`) and the peer leaves the live map, which is what
    /// makes the UI stop offering Send and start offering Pair again.
    ///
    /// `DeviceLost` is emitted only when an entry actually left the map, so a
    /// revoke for a peer this launch never saw is silent rather than a spurious
    /// "device left" event.
    ///
    /// Revocation is TERMINAL. The peer's queued outbox rows and their staged
    /// bytes are purged, its live session is dropped, and its liveness state is
    /// forgotten, so no later drain can deliver to a peer this device no longer
    /// trusts. The open outbound transfers rows of the peer become canceled;
    /// the rows stay as history. `DeviceState { online: false }` tells the UI
    /// the peer is gone.
    pub async fn revoke_pairing(&self, peer_device_id: [u8; 16]) -> Result<()> {
        // Tell the peer first, while the pairing still counts as trusted. The
        // notice is best effort and never blocks the revoke below. An
        // undelivered notice is kept and sent when the peer returns.
        let was_trusted = self.db.is_trusted(&peer_device_id);
        let delivered = self.notify_unpaired(peer_device_id).await;
        // Collect BEFORE the delete: the payload ids name the staging dirs.
        let payloads: Vec<[u8; 16]> = self
            .db
            .list_outbox_for_peer(&peer_device_id)?
            .into_iter()
            .map(|row| row.payload_id)
            .collect();

        self.db.revoke_pairing(&peer_device_id)?;
        forget_peer_version(&self.peer_versions, &peer_device_id);
        if was_trusted && !delivered {
            self.db.add_unpair_notice(&peer_device_id)?;
        }
        delete_send_plans_of(&self.db, &peer_device_id);
        self.db.delete_outbox_for_peer(&peer_device_id)?;
        // The transfers rows stay as history, but the open outbound ones can
        // never move now that the outbox rows are gone. Close them.
        let canceled = self
            .db
            .cancel_outbound_transfers_for_peer(&peer_device_id)?;
        for payload_id in &payloads {
            if let Err(e) = self.staging.cleanup(payload_id) {
                // A staging dir already gone is not a failed revoke, but a real
                // IO error must be visible.
                tracing::warn!(
                    payload = %short_id(payload_id),
                    "staging cleanup failed during revoke: {}",
                    log_err(&e)
                );
            }
        }
        self.sessions.lock().await.revoke(&peer_device_id);
        self.status.lock().await.forget(&peer_device_id);

        // A peer that the network showed us stays in the list as a nearby device
        // that is NOT paired, so the user can pair it again. A device that stays
        // on the Wi-Fi announces nothing new after an unpair, so a removed entry
        // would never come back. A peer that is only a saved address (seeded at
        // start, never seen) is dropped: nothing says it is there.
        let only_saved = self.seeded.lock().await.remove(&peer_device_id);
        let nearby = {
            let mut map = self.devices.lock().await;
            if only_saved {
                if map.remove(&peer_device_id).is_some() {
                    let _ = self.tx.send(EngineEvent::DeviceLost(peer_device_id));
                }
                false
            } else if let Some(d) = map.get_mut(&peer_device_id) {
                d.paired = false;
                true
            } else {
                false
            }
        };
        let _ = self.tx.send(EngineEvent::PairingRevoked(peer_device_id));
        self.announce_device_state(peer_device_id, nearby).await;
        // Revocation forgets the peer, so drop the announced-offline record
        // too. A later re-pair learns a fresh state and must not be held back.
        self.announced_offline.lock().await.remove(&peer_device_id);
        tracing::info!(
            peer = %short_id(&peer_device_id),
            purged = payloads.len(),
            canceled,
            "pairing revoked"
        );
        Ok(())
    }

    /// Refuse a peer whose pairing row is revoked. Called on the inbound path
    /// after the Hello, before the transfer Noise prologue is built, so a
    /// revoked peer never reaches the handshake.
    pub async fn connection_allowed(&self, peer: &[u8; 16]) -> Result<()> {
        Self::refuse_revoked(&self.db, peer)
    }

    /// Static form of the revoked-peer guard, usable from the static
    /// `handle_inbound`, which holds `db` and not `&self`.
    fn refuse_revoked(db: &Db, peer: &[u8; 16]) -> Result<()> {
        if db.is_revoked(peer)? {
            return Err(CoreError::Protocol("peer pairing revoked".into()));
        }
        Ok(())
    }

    /// Record the protocol version of a peer with no trust check. An
    /// integration test has no mDNS, so it calls this. `note_announce`
    /// applies the trust gate.
    #[doc(hidden)]
    pub fn note_peer_version(&self, peer: [u8; 16], version: u16) {
        if let Ok(mut versions) = self.peer_versions.lock() {
            versions.insert(peer, version);
        }
    }

    /// Run the version step of an mDNS announce. An integration test has no
    /// mDNS, so it calls this.
    #[doc(hidden)]
    pub fn note_announce(&self, peer: [u8; 16], version: u16) {
        let trusted = self.db.is_trusted(&peer);
        note_announced_version(&self.peer_versions, peer, version, trusted);
    }

    /// Run the step of an mDNS `Lost` event. An integration test has no mDNS,
    /// so it calls this.
    #[doc(hidden)]
    pub async fn note_lost(&self, peer: [u8; 16]) {
        handle_lost(&self.devices, &self.tx, self.identity.device_id(), peer).await;
    }

    /// The recorded protocol version of a peer, for a test.
    #[doc(hidden)]
    pub fn peer_version(&self, peer: [u8; 16]) -> Option<u16> {
        self.peer_versions.lock().ok()?.get(&peer).copied()
    }

    /// R-T11-3: the registry resolves a peer's address from the device map, so a
    /// caller that was GIVEN an address (the CLI's `send --to`) must seed it.
    /// Discovery inserts the same entry; this is the one-shot path.
    ///
    /// An address the caller supplied WINS over a discovery-inserted one, and
    /// what the code actually guarantees is this:
    ///
    /// * the `addr` on the map is always the caller's, for an existing entry as
    ///   well as a new one -- so `send_secure` never dials an address the caller
    ///   did not name;
    /// * the `name` is NEVER taken from the caller for an existing entry,
    ///   because the caller has no better one to offer (daak-cli passes the hex
    ///   device id) and the UI is already showing the discovered name.
    ///
    /// It does NOT guarantee the map matches what a peer last advertised over
    /// mDNS: this path is authoritative and can differ from discovery, by
    /// design. Discovery re-announces on a timer, so a peer that later advertises
    /// a different address overwrites this again -- which is why re-addressing
    /// here has to be VISIBLE (below) rather than silent.
    ///
    /// The emitted `DeviceFound` is for the CHANGE case only, and only on an
    /// address that really changed:
    ///
    /// * a fresh insert stays SILENT, unchanged from before this method ever
    ///   mutated anything. Discovery is what announces a newly seen peer, and a
    ///   caller seeding one was told about it already -- emitting here would
    ///   double-report every seeded peer and invent a "discovery" for a peer
    ///   that discovery has not seen;
    /// * a changed address EMITS, because the discovery path emits on insert
    ///   only (`is_new`), so a re-address would otherwise leave the UI holding
    ///   an address nothing listens on, silently, until the next announce.
    ///   Both bridges already carry a full `DeviceInfo` on `DeviceFound` and
    ///   the UI store merges one by device id, so a re-address needs no new wire
    ///   variant and no field.
    ///
    /// The devices lock is held only across the map mutation and dropped before
    /// the send, so a subscriber that is slow to drain its channel cannot stall
    /// the outbox wake-up below.
    pub async fn note_peer(&self, peer: [u8; 16], name: &str, addr: SocketAddr) {
        // R42g: read the pairing row BEFORE taking the map lock. This is a
        // discovery path; trust comes from the store, and a store read under
        // the map lock would hold it across a disk access.
        let paired = self.db.is_trusted(&peer);
        let mut devices = self.devices.lock().await;
        // None unless an EXISTING entry changed address. `and_modify` cannot
        // report "changed" vs "left alone" without a captured flag, so the
        // entry is matched directly and the old DeviceInfo is read back out of
        // it -- one value, not two sources of truth.
        let re_addressed = match devices.entry(peer) {
            std::collections::hash_map::Entry::Occupied(mut e) => {
                if e.get().addr == addr {
                    None
                } else {
                    e.get_mut().addr = addr;
                    Some(e.get().clone())
                }
            }
            std::collections::hash_map::Entry::Vacant(e) => {
                e.insert(DeviceInfo {
                    device_id: peer,
                    name: name.to_string(),
                    addr,
                    // R42g: the same rule as the browser above -- a discovered
                    // peer is unpaired until a pairing row says otherwise.
                    paired,
                });
                None
            }
        };
        drop(devices);
        if let Some(info) = re_addressed {
            let _ = self.tx.send(EngineEvent::DeviceFound(info));
        }
        // Seeding an address means the peer is reachable NOW, so wake the drain
        // the same way the discovery and presence handlers do. Without this the
        // one-shot path (daak-cli `send --to`) would leave a queued row waiting
        // for the 5s poll tick and its backoff, and the reconnect this method
        // exists to enable would land up to one backoff late.
        self.outbox.notify_peer_online(peer);
        Self::deliver_pending_unpair(&self.db, &self.identity, peer, addr);
    }

    pub fn identity(&self) -> &Identity {
        self.identity.as_ref()
    }

    pub async fn display_name(&self) -> String {
        self.profile.lock().await.resolved_name.clone()
    }

    /// This device's own identity and advertised name.
    ///
    /// `set_display_name` existed with no reader, so a UI could WRITE a name
    /// and never show what the device was actually called -- Settings opened on
    /// an empty box, and first-run onboarding had nothing real to prefill.
    /// One call answers both: the RESOLVED name (with any LAN-collision
    /// suffix, which is the name peers see and the one a user must be able to
    /// change) plus the device id, as hex like every other id on this API.
    pub async fn self_profile(&self) -> (String, [u8; 16]) {
        (
            self.profile.lock().await.resolved_name.clone(),
            self.identity.device_id(),
        )
    }

    /// The name the user last asked for, BEFORE LAN collision resolution.
    ///
    /// `self_profile` answers the RESOLVED name, which carries an
    /// adjective/animal prefix when a peer already holds the base name
    /// (`naming::unique_display_name`). That prefix is a LAN artifact and not a
    /// name the user typed, so a rename box that prefills from it shows a
    /// string nobody typed and cannot be typed back. A caller that needs the
    /// user's own words reads THIS; the resolved name stays the peer-visible
    /// one and is what `display_name` and `self_profile` report.
    pub async fn base_display_name(&self) -> String {
        self.profile.lock().await.base_name.clone()
    }

    /// Every transfer row, newest first, narrowed by an optional state and an
    /// optional peer. This is the ONLY reader listTransfers() needs: both the
    /// FFI and daakd go through the Engine so the two deployments cannot
    /// disagree on what the filter means or on the ordering.
    pub fn list_transfers(
        &self,
        state: Option<&str>,
        peer_device_id: Option<[u8; 16]>,
    ) -> Result<Vec<TransferRow>> {
        self.db.list_transfers(state, peer_device_id.as_ref())
    }

    /// Every received payload, newest first.
    pub fn list_inbox(&self) -> Result<Vec<InboxRow>> {
        let mut rows = self.db.list_inbox()?;
        // One manifest decode for each transfer in each call, also when two
        // rows name one transfer.
        let mut roots: std::collections::HashMap<[u8; 16], Vec<String>> =
            std::collections::HashMap::new();
        for r in rows.iter_mut() {
            r.group_roots = match roots.get(&r.transfer_id) {
                Some(known) => known.clone(),
                None => {
                    let found = crate::store::inbox::group_roots(&self.db, &r.transfer_id)?;
                    roots.insert(r.transfer_id, found.clone());
                    found
                }
            };
        }
        Ok(rows)
    }

    // One page of the thread of a peer: sent and received items together,
    // oldest first within the page. See crate::thread.
    pub fn list_thread(
        &self,
        peer_device_id: [u8; 16],
        limit: u32,
        before: Option<&str>,
    ) -> Result<crate::thread::ThreadPage> {
        crate::thread::list_thread(&self.db, &peer_device_id, limit, before)
    }

    // The whole text of one thread item. The page cuts a long text, and this
    // does not. See crate::thread::item_text.
    pub fn item_text(&self, transfer_id: [u8; 16], item_index: u32) -> Result<String> {
        crate::thread::item_text(&self.db, &transfer_id, item_index)
    }

    /// R42p: record where the platform MOVED this payload's files.
    ///
    /// SQLite is the source of truth for a saved path, and the move happens
    /// outside the engine (a SAF tree on Android has no path the engine can
    /// write to). So the platform reports the new locations back, and the row
    /// keeps pointing at the files the user actually has.
    pub fn replace_inbox_paths(&self, payload_id: [u8; 16], paths: Vec<String>) -> Result<()> {
        self.db.replace_inbox_paths(&payload_id, &paths)?;
        // The Thread screen refetches on transfer.item. The rewrite changed
        // transfer_items.dest_path, so announce each item that now names one of
        // the new paths.
        for item in self.db.list_items(&payload_id)? {
            if let Some(p) = &item.dest_path {
                if paths.contains(p) {
                    let _ = self.tx.send(EngineEvent::TransferItem {
                        transfer_id: payload_id,
                        item_index: item.item_index,
                        state: item.state.clone(),
                        dest_path: Some(p.clone()),
                    });
                }
            }
        }
        Ok(())
    }

    /// Rename this device and re-advertise. The new base name goes through the
    /// SAME collision resolution startup uses, so two devices renamed "phone"
    /// on one LAN do not end up advertising one name -- and the resolved name
    /// (with any suffix) is what presence and the pairing bundle report.
    ///
    /// SERIALISED against other renames by `rename_lock`, and the whole body
    /// is inside that one critical section. Two clients on two daemon
    /// connections can call this at once, and the write and the publish are
    /// separate steps, so an unserialised pair could leave the file and the
    /// advertisement disagreeing. Readers are NOT blocked by the resolve: the
    /// lock is separate from `profile` for exactly that reason.
    ///
    /// The base name is PERSISTED, in the settings table, before the resolve.
    /// Before this, a rename lived only in the in-memory Profile and every
    /// launch reverted it, because every shipped entry point passes the same
    /// literal at start. `Engine::start` reads the stored name back and
    /// prefers it over its argument.
    ///
    /// TWO FAILURES, AND THEY DO NOT LEAVE THE SAME STATE.
    ///
    /// A failed WRITE is the clean one: nothing has moved, so the device is
    /// still called what it was called before AND the file still holds the old
    /// name. The next launch resolves the old name. Nothing is lost.
    ///
    /// A failed RESOLUTION is the half-renamed case on purpose. The file now
    /// holds the name the user typed, and the advertisement still runs the old
    /// one, so peers see the old name until the next launch. That is deliberate:
    /// the database holds the user's INTENT and the advertisement is a result
    /// of it, so a failure to compute the result must not throw the intent
    /// away. The old name is still what every peer sees, and the typed name is
    /// still recoverable on the next launch.
    ///
    /// The other order was rejected for this reason. Advertising first and
    /// storing second would leave the OLD name in the file with nothing to
    /// recover from, so a user whose save failed would keep the old name for
    /// ever and the next launch would silently overwrite their attempt.
    pub async fn set_display_name(&self, name: String) -> Result<()> {
        if name.trim().is_empty() {
            return Err(CoreError::Protocol("display name must not be empty".into()));
        }
        // The whole rename is one critical section: write, resolve, publish.
        // Two renames must not be able to interleave, because the write and the
        // publish are separate steps with a slow resolve between them. Taking
        // this lock BEFORE the write is what makes the file and the
        // advertisement always agree. See the `rename_lock` field.
        let _rename = self.rename_lock.lock().await;
        // SAVE FIRST, THEN RESOLVE AND ADVERTISE.
        //
        // The database holds what the user asked for; the advertised name is
        // a RESULT of it, after collision resolution. So the base name goes in
        // first, and a failed write returns here, before the advertiser moves.
        // That ordering is what keeps a failed save recoverable: the old name
        // is still the advertised one AND still in the file, so the next
        // launch resolves the name the user typed. The other order would leave
        // the old name in the file forever with nothing to recover from.
        //
        // The BASE name, not the resolved one: `resolved` is computed further
        // down and carries a LAN-collision suffix. Storing it would make a
        // device that booted as "daak-2" unable to go back to "daak".
        self.db.set_setting(DISPLAY_NAME_KEY, name.as_bytes())?;
        // Resolve OUTSIDE the lock. The name check waits on a socket with std
        // timeouts (about 650 ms). start_resolving_off_runtime runs that wait
        // on a blocking thread, so it does not hold a tokio worker. The
        // profile mutex stays free, so display_name() and pairing_bundle()
        // readers do not wait for the check.
        // The SAME bind IP as startup: a rename must not republish a record
        // pointing at a different interface than the listener is on.
        let (advertiser, resolved) = crate::discovery::start_resolving_off_runtime(
            name.clone(),
            self.local_addr.port(),
            self.identity.device_id(),
            // The SAME normalisation as startup (see the call there): a rename
            // must not republish a literal wildcard, nor fall back to the auto
            // form that publishes every interface address.
            advertise_bind_ip(self.local_addr),
        )
        .await?;
        let mut p = self.profile.lock().await;
        // The new advertiser is created BEFORE the old one is stopped (above vs
        // below), so there is no zero-advertisement window even though the lock
        // is now taken later.
        p.advertiser.stop();
        p.advertiser = advertiser;
        p.base_name = name;
        p.resolved_name = resolved;
        // The announce loop reads `resolved_name` from this profile every tick
        // and republishes it, so a rename does not announce here.
        Ok(())
    }

    /// Set this device's advertised presence (online | away).
    ///
    /// The announce loop reads `presence_state` from this profile every tick,
    /// so the new state reaches peers within one interval. The state is
    /// remembered so a later tick keeps sending the state the user chose.
    pub async fn set_presence(&self, state: PresenceState) -> Result<()> {
        let mut p = self.profile.lock().await;
        p.presence_state = state;
        // Away is a self-declaration to peers, so the outbox drain must also
        // stop treating us as reachable. Presence is what tells a peer that,
        // and notify_peer_online only ever wakes the drain for OUR side, so
        // there is nothing further to do here.
        Ok(())
    }

    pub async fn pairing_bundle(&self) -> PairingBundle {
        PairingBundle::new(self.identity.public(), self.display_name().await)
    }

    pub async fn offer_pairing(
        &self,
        peer: PairingBundle,
        mode: PairMode,
        code: Option<String>,
    ) -> Result<()> {
        *self.pending_pairing.lock().await = Some(PendingPairing {
            arm: PendingArm::Expected(peer),
            mode,
            code,
        });
        // R5: only one mode is armed, so a QR arm clears any live code.
        let mut slot = self.code_slot.lock().await;
        clear_code_slot(&mut slot);
        Ok(())
    }

    /// Arm the accept slot for the FIRST inbound pairing without naming the
    /// peer. This is the host half of spec 3.3 Mode A: the host shows its QR
    /// and taps Arm, and needs no bundle of its own.
    ///
    /// One-shot by construction -- the accept loop TAKES the slot -- so a host
    /// that wants to pair a second device arms again. REPLACES any pending arm,
    /// exactly as `offer_pairing` does. See `PendingArm::Open` for what this
    /// stops constraining.
    pub async fn offer_inbound_pairing(&self, mode: PairMode) -> Result<()> {
        *self.pending_pairing.lock().await = Some(PendingPairing {
            arm: PendingArm::Open,
            mode,
            code: None,
        });
        // R5: only one mode is armed, so an open QR arm clears any live code.
        let mut slot = self.code_slot.lock().await;
        clear_code_slot(&mut slot);
        Ok(())
    }

    /// Offer a manual code for an inbound code-mode pairing. Replaces any
    /// earlier code and clears an open QR arm, so only one mode is armed (R5).
    pub async fn offer_code_pairing(&self, code: String) -> Result<()> {
        self.offer_code_pairing_with_ttl(code, CODE_TTL).await
    }

    /// As `offer_code_pairing`, with an explicit lifetime. Tests use a short one.
    pub async fn offer_code_pairing_with_ttl(
        &self,
        code: String,
        ttl: std::time::Duration,
    ) -> Result<()> {
        let generation = self
            .code_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        {
            let mut slot = self.code_slot.lock().await;
            arm_code_slot(&mut slot, code, ttl, generation);
        }
        *self.pending_pairing.lock().await = None;
        Ok(())
    }

    /// Disarm the code. The host screen calls this when it leaves the panel, so
    /// a later connection cannot START a code handshake. A handshake that took a
    /// try before the cancel can still finish. The confirmation gate limits the
    /// harm.
    pub async fn cancel_code_pairing(&self) {
        let mut slot = self.code_slot.lock().await;
        clear_code_slot(&mut slot);
    }

    /// The host's view of the code slot. The screen polls this once per second,
    /// so the engine is the only clock. It NEVER mutates.
    pub async fn code_pairing_status(&self) -> CodePairingStatus {
        let slot = self.code_slot.lock().await;
        if let Some(a) = slot.armed.as_ref() {
            let now = std::time::Instant::now();
            if a.expires_at > now {
                return CodePairingStatus {
                    state: CodePairingState::Armed,
                    remaining_ms: (a.expires_at - now).as_millis() as u64,
                    tries_left: CODE_MAX_TRIES.saturating_sub(a.attempts),
                };
            }
            // Read the deadline, not the slot: the host must see the expiry with
            // no connection, because the joiner has not typed the code yet.
            return CodePairingStatus {
                state: CodePairingState::Expired,
                remaining_ms: 0,
                tries_left: 0,
            };
        }
        CodePairingStatus {
            state: match slot.end {
                Some(CodeEnd::Expired) => CodePairingState::Expired,
                Some(CodeEnd::Exhausted) => CodePairingState::Exhausted,
                Some(CodeEnd::Cancelled) => CodePairingState::Cancelled,
                None => CodePairingState::Idle,
            },
            remaining_ms: 0,
            tries_left: 0,
        }
    }

    pub async fn accept_pairing_once(&self) -> Result<String> {
        Ok(self.accept_pairing_once_with_peer().await?.0)
    }

    /// As `accept_pairing_once`, and also returns the peer that paired. The
    /// host needs the id to confirm the SAS, and the id is available at this
    /// point only.
    #[tracing::instrument(name = "pairing", skip_all, fields(peer = tracing::field::Empty))]
    pub async fn accept_pairing_once_with_peer(&self) -> Result<(String, [u8; 16])> {
        let mut rx = self.pairing_rx.lock().await;
        let (sas, peer) = rx
            .recv()
            .await
            .ok_or_else(|| CoreError::Protocol("pairing channel closed".into()))?;
        tracing::Span::current().record("peer", tracing::field::display(short_id(&peer)));
        Ok((sas, peer))
    }

    #[tracing::instrument(
        name = "pairing",
        skip_all,
        fields(peer = %short_id(&peer.identity.device_id))
    )]
    pub async fn pair_with(
        &self,
        addr: SocketAddr,
        peer: PairingBundle,
    ) -> Result<(String, [u8; 16])> {
        let mut conn = tcp::dial(addr).await?;
        // R2: the inbound side reads a Hello before the Noise handshake, so the
        // initiator must send one first (pairing::pair would otherwise deadlock).
        conn.send(
            0,
            RecordType::Control,
            Bytes::from(Hello::pairing(self.identity.device_id()).to_cbor()?),
        )
        .await?;
        // The host may have armed the OPEN slot (spec 3.3 Mode A: the joiner is
        // the only side that scanned, so the host has no bundle of ours), which
        // needs our static keys before it can build the Noise XX prologue. So
        // the joiner offers its identity in-band, exactly as pair_with_code
        // already does. This is ADDITIVE on the wire: a bundle-matched host
        // never reads it, because `recv_handshake` skips non-Handshake frames
        // and `pair` reads nothing between the Hello and the first handshake
        // message. A host that IS open-armed reads it here and refuses if the
        // advertised device id disagrees with the Hello.
        conn.send(
            0,
            RecordType::Control,
            Bytes::from(self.identity.public().to_cbor()?),
        )
        .await?;
        let local = self.pairing_bundle().await;
        let (pairing, sas) = crate::pairing::pair(
            &mut conn,
            self.identity.as_ref(),
            &local,
            &peer,
            true,
            PairMode::Qr,
            None,
        )
        .await?;
        // R42e: tell the host where to dial US. Its socket view of this
        // connection is our ephemeral source port -- closed the moment this
        // function returns -- and the host stored that port as our address, so
        // every host-to-joiner send died on connection refused.
        Self::send_listen_addr(&mut conn, self.local_addr(), &local.name).await;
        // R42d: `addr` is the host we just completed a Noise XX handshake
        // with, so it is a proven address and not a guess.
        Self::commit_pairing(
            &self.db,
            &pairing,
            &self.tx,
            Some((&self.devices, addr)),
            self.confirm_required
                .load(std::sync::atomic::Ordering::Relaxed),
        )
        .await?;
        Ok((sas, pairing.peer_device_id))
    }

    /// Manual-code pairing: no pre-scanned QR bundle. The initiator sends its
    /// identity in-band, reads the responder's identity, then runs the SPAKE2
    /// exchange inside `pairing::pair` with `PairMode::Code`.
    // `skip_all`: the span must not record the pairing code.
    #[tracing::instrument(name = "pairing", skip_all, fields(peer = tracing::field::Empty))]
    pub async fn pair_with_code(&self, addr: SocketAddr, code: &str) -> Result<(String, [u8; 16])> {
        let mut conn = tcp::dial(addr).await?;
        conn.send(
            0,
            RecordType::Control,
            Bytes::from(Hello::pairing(self.identity.device_id()).to_cbor()?),
        )
        .await?;
        conn.send(
            0,
            RecordType::Control,
            Bytes::from(self.identity.public().to_cbor()?),
        )
        .await?;
        let peer_public = read_identity_public(&mut conn).await?;
        tracing::Span::current().record(
            "peer",
            tracing::field::display(short_id(&peer_public.device_id)),
        );
        // The host identity carries no name, so use the hex id until the host
        // sends its display name below.
        let name = hex::encode(peer_public.device_id);
        let peer = PairingBundle::new(peer_public, name);
        let local = self.pairing_bundle().await;
        let (mut pairing, sas) = crate::pairing::pair(
            &mut conn,
            self.identity.as_ref(),
            &local,
            &peer,
            true,
            PairMode::Code,
            Some(code),
        )
        .await?;
        // R42e, same frame as the QR path above.
        Self::send_listen_addr(&mut conn, self.local_addr(), &local.name).await;
        // Order, so neither side blocks: the joiner sends its frame first and
        // then reads, and the host reads the joiner frame first and then sends
        // its own. The host frame carries the host display name. Replace the
        // hex fallback with that name.
        apply_announced_name(&mut pairing, Self::read_listen_addr(&mut conn).await);
        // R42d, same argument as `pair_with` above.
        Self::commit_pairing(
            &self.db,
            &pairing,
            &self.tx,
            Some((&self.devices, addr)),
            self.confirm_required
                .load(std::sync::atomic::Ordering::Relaxed),
        )
        .await?;
        Ok((sas, pairing.peer_device_id))
    }

    pub async fn send_secure(
        &self,
        peer_device_id: [u8; 16],
        manifest: Manifest,
        paths: Vec<Option<PathBuf>>,
    ) -> Result<[u8; 16]> {
        let transfer_id = manifest.payload_id;
        let r = send_secure_with(
            &self.sessions,
            peer_device_id,
            &manifest,
            &paths,
            &self.tx,
            &self.db,
            resume_wait_for(&self.peer_versions, &peer_device_id),
        )
        .await;
        if r.is_err() {
            // A direct send has no retry, so a row that this send marked
            // active must not stay active.
            let _ = self
                .db
                .set_transfer_state_from(&transfer_id, &["active"], "failed");
        }
        r.map(|()| transfer_id)
    }

    /// Queue a send with no online peer present; the worker drains it on reconnect.
    /// W-FW-2: this is the production share entry point and it has NO in-repo
    /// caller yet, on purpose. daak-cli's `Send` must stay on blocking
    /// send_secure (it prints "sent <id>" and exits, so a queued id would be a
    /// lie). The caller that must be wired is the TurboModule/FFI share
    /// surface, which is Phase 4 work.
    pub async fn enqueue_outbox_send(
        &self,
        peer_device_id: [u8; 16],
        mut manifest: Manifest,
        paths: Vec<PathBuf>,
    ) -> Result<[u8; 16]> {
        // The receiver refuses a manifest whose sender is not the authenticated
        // peer. Callers may pass a placeholder, so the engine writes its own id.
        manifest.sender.device_id = self.pairing_bundle().await.identity.device_id;
        let payload_id = manifest.payload_id;
        crate::outbox::enqueue(&self.db, &self.staging, &peer_device_id, &manifest, &paths)?;
        // Try immediately in case the peer is already online; harmless if not.
        self.outbox.notify_peer_online(peer_device_id);
        Ok(payload_id)
    }

    /// Queue a send of one batch of a larger share. Each item carries the
    /// share tag. The payload id comes from the peer, the tag, and `attempt`.
    /// The text of `share` can be in upper case. The engine stores it in lower
    /// case.
    ///
    /// A row for the id can already exist in any state: pending, sending,
    /// failed, canceled, or done. Then the call returns `Ok(id)` and adds no
    /// second row and no second staged copy. To send the batch again after a
    /// cancel or a failure, call with `attempt + 1`, or retry the transfer.
    /// Two calls with the same id at the same time give one row.
    pub async fn send_files_tagged(
        &self,
        peer_device_id: [u8; 16],
        paths: Vec<PathBuf>,
        share: String,
        batch: String,
        attempt: u32,
    ) -> Result<[u8; 16]> {
        let share = share.to_ascii_lowercase();
        let (k, m) = crate::manifest::parse_batch_tag(&share, &batch)?;
        let id = crate::manifest::tagged_payload_id(&peer_device_id, &share, k, attempt)?;
        // One tagged send at a time. The check, the staging, and the enqueue
        // are one step. Without the guard, two calls can both see no row.
        let _guard = self.tagged_send_lock.lock().await;
        if self.db.get_outbox(&id)?.is_some() {
            return Ok(id);
        }
        // No row: a staged directory for this id is an orphan from a crash.
        if let Err(e) = self.staging.cleanup(&id) {
            tracing::warn!("orphan staging cleanup failed: {}", log_err(&e));
        }
        let sender = crate::manifest::DeviceRef {
            device_id: self.identity.device_id(),
            name: self.display_name().await,
        };
        let (manifest, sources) = crate::manifest::from_picked_paths_tagged(
            sender,
            &paths,
            crate::manifest::CHUNK_SIZE_DEFAULT,
            &peer_device_id,
            &share,
            k,
            m,
            attempt,
        )?;
        self.enqueue_outbox_send(peer_device_id, manifest, sources)
            .await
    }

    /// Keep the plan of a batched send. The text is opaque: the engine does
    /// not parse it. A second save for the same peer and share replaces the
    /// first. Only a trusted peer can have a plan.
    pub fn save_send_plan(&self, peer: [u8; 16], share: &str, json: &str) -> Result<()> {
        let key = send_plan_key(&peer, share)?;
        if json.len() > SEND_PLAN_MAX_BYTES {
            return Err(CoreError::Protocol("send plan is too large".into()));
        }
        if !self.db.is_trusted(&peer) {
            return Err(CoreError::Protocol("peer is not paired".into()));
        }
        // A save for a share that exists replaces it. A new share counts.
        let existing = self
            .db
            .list_settings_with_prefix(&send_plan_prefix(&peer))?;
        if existing.len() >= SEND_PLAN_MAX_PER_PEER && !existing.iter().any(|(k, _)| *k == key) {
            return Err(CoreError::Protocol("too many send plans".into()));
        }
        self.db.set_setting(&key, json.as_bytes())
    }

    /// The saved plans of one peer as JSON text:
    /// `[{"share":"<hex>","plan":"<plan text>"}]`. Each plan is a JSON string.
    pub fn list_send_plans(&self, peer: [u8; 16]) -> Result<String> {
        let prefix = send_plan_prefix(&peer);
        let mut out = Vec::new();
        for (key, value) in self.db.list_settings_with_prefix(&prefix)? {
            let Some(share) = key.strip_prefix(prefix.as_str()) else {
                continue;
            };
            // A value that is not UTF-8 cannot come from `save_send_plan`.
            let Ok(plan) = String::from_utf8(value) else {
                continue;
            };
            out.push(serde_json::json!({ "share": share, "plan": plan }));
        }
        serde_json::to_string(&out).map_err(|e| CoreError::Protocol(e.to_string()))
    }

    /// Remove the plan of one share. A missing plan is not an error.
    pub fn delete_send_plan(&self, peer: [u8; 16], share: &str) -> Result<()> {
        self.db.delete_setting(&send_plan_key(&peer, share)?)
    }

    /// A platform told the daemon to drain now: a timer, a network change or a
    /// SIGUSR1. The trigger drains every due row.
    pub fn background_wake(&self) {
        self.outbox.wake(DrainTrigger::PlatformWake);
    }

    /// Turn battery-saver mode on or off. The engine keeps the flag. The
    /// retry wait does not read it (spec section 2: battery saver does not
    /// change the wait).
    pub fn set_battery_saver(&self, on: bool) {
        self.battery_saver
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// Cancel a queued or in-flight outbound transfer and discard its staged files.
    pub fn cancel(&self, transfer_id: [u8; 16]) -> Result<()> {
        cancel_with(&self.db, &self.staging, transfer_id)
    }

    /// Re-arm a failed or backed-off outbound transfer and poke the outbox worker.
    pub fn retry(&self, transfer_id: [u8; 16]) -> Result<()> {
        match retry_with(&self.db, transfer_id)? {
            Some(peer) => self.outbox.notify_peer_online(peer),
            // M-2: without this, a UI tapping Retry on an actively-sending row
            // gets Ok(()) and nothing at all happens.
            None => tracing::info!(
                "outbox retry refused: transfer {} is not in a re-armable state",
                short_id(&transfer_id)
            ),
        }
        Ok(())
    }

    /// Read one held-back item back and report what this device actually has.
    ///
    /// WHY A LOCAL RE-CHECK AND NOT A RE-FETCH. The prototype's button reads
    /// "Ask the sender again", which implies a receiver-initiated re-request.
    /// Daak's wire protocol cannot express that, and pretending it can is the
    /// one thing this method must not do. The protocol is PUSH-ONLY:
    /// `send_transfer` writes a manifest plus chunks and then reads exactly one
    /// Ack; `handle_inbound` only ever calls `receive_transfer`. No message lets
    /// a receiver name a payload and an item to a sender, and no path lets a
    /// sender serve one. `due_outbox` returns OUTBOUND rows only, so an inbound
    /// transfer has no outbox row to re-pend either. A real re-fetch is a new
    /// control message plus a new serve path on the sender -- Phase 7 wire work,
    /// not a screen.
    ///
    /// So this reports instead of re-requesting: it reads the held file,
    /// recomputes its BLAKE2b-256, and hands back BOTH fingerprints alongside
    /// what was really recorded about the item. It MUTATES NOTHING -- no state
    /// change, no move, no delete. There is deliberately no "recovered" branch,
    /// because there cannot be one: the held bytes are the exact bytes that
    /// just failed this comparison, so re-reading them can only reproduce the
    /// same hash and the same mismatch. The only way to make that branch fire
    /// would be to overwrite the sender's attested hash, which forges the one
    /// attestation that makes quarantine worth having.
    pub fn quarantine_report(
        &self,
        transfer_id: [u8; 16],
        item_index: u32,
    ) -> Result<QuarantineReport> {
        let item = require_item(&self.db, transfer_id, item_index)?;
        // The receiver recorded dest_path as the HELD path for a quarantined
        // item, so that is the file to read. Only its LEAF identifies the slot:
        // the full stored string is never joined onto the root, because a
        // persisted path is data and reading one back verbatim would turn a
        // corrupt row into a path-traversal primitive.
        let quarantine = Quarantine::new(self.out_dir.join("quarantine"));
        let held = quarantine.slot(&transfer_id, &held_leaf(&item)?);
        let expected = item.hash.ok_or_else(|| {
            CoreError::Protocol(format!(
                "item {item_index} of transfer {} has no fingerprint to check against",
                hex::encode(transfer_id)
            ))
        })?;
        // No path in the text: `daakd` logs it, and the path ends in the
        // user file name.
        let f = std::fs::File::open(&held).map_err(|e| {
            CoreError::Transfer(format!(
                "held-back file for item {item_index} is unreadable: {:?}",
                e.kind()
            ))
        })?;
        let actual = crate::hash::blake2b256_reader(f)?;
        let transfer = self.db.get_transfer(&transfer_id)?;
        // The peer's PAIRED label. It is the only name this device ever wrote
        // down for that sender, so it is the only one that can be shown -- and
        // `None` (never recorded, pairing since revoked) stays `None` rather
        // than becoming an id prefix dressed up as a name.
        let sender_name = transfer
            .as_ref()
            .and_then(|t| self.db.get_pairing(&t.peer_device_id).ok().flatten())
            .and_then(|p| p.label);
        Ok(QuarantineReport {
            transfer_id,
            item_index,
            name: item.name.clone(),
            size: item.size,
            sender_name,
            sender_device_id: transfer.as_ref().map(|t| t.peer_device_id),
            received_at: transfer.as_ref().map(|t| t.updated_at),
            expected,
            actual,
            held_path: held.to_string_lossy().into_owned(),
        })
    }

    /// Every item this device is currently holding back, newest arrival first.
    ///
    /// The DISCOVERY half of `quarantine_report`. Without it the "Held back"
    /// screen would need the user to supply a transfer id and an item index they
    /// have never seen, and the only way to get those is to guess indexes until
    /// one stops erroring -- which would also mean hashing every item of every
    /// transfer to find the held ones. This walks the transfer rows, keeps the
    /// `quarantined` item rows and reads each one.
    ///
    /// One held item whose file has gone missing is an ERROR, not a silent
    /// skip: the row says bytes are being held, so a report that quietly omits
    /// it would leave a permanently-ignored item the screen can never offer to
    /// delete. `quarantine_report` is the authority on whether the file is
    /// readable, and this surfaces its verdict instead of hiding it.
    pub fn list_quarantine_reports(&self) -> Result<Vec<QuarantineReport>> {
        let mut out = Vec::new();
        for t in self.db.list_transfers(None, None)? {
            for item in self.db.list_items(&t.transfer_id)? {
                if item.state != "quarantined" {
                    continue;
                }
                out.push(self.quarantine_report(t.transfer_id, item.item_index)?);
            }
        }
        // Newest arrival first, matching the Inbox's own ordering, so the row a
        // user recognises is the first one they see. Stable on a tie because
        // `received_at` is a whole second.
        out.sort_by(|a, b| {
            b.received_at
                .cmp(&a.received_at)
                .then(b.item_index.cmp(&a.item_index))
        });
        Ok(out)
    }

    /// Discard a held-back item for good.
    ///
    /// Removes the held file and the item row, then recomputes the transfer's
    /// summary so a transfer whose last outstanding item the user gave up on
    /// stops reading as if something were still outstanding.
    ///
    /// The file goes first: a leftover row is a visible inconsistency the user
    /// could act on, whereas a leftover file that no row can find is not. A file
    /// that is ALREADY gone is success -- deleting it again is what the user
    /// asked for -- and require_item has already established that the row
    /// exists, so this cannot turn a bogus id into a silent no-op.
    pub fn delete_quarantined_item(&self, transfer_id: [u8; 16], item_index: u32) -> Result<()> {
        let item = require_item(&self.db, transfer_id, item_index)?;
        // ONLY a held-back item. `require_item` proves the row exists, which is
        // not enough: a `done` item's file lives at the receiver's final path,
        // and `held_leaf` would resolve that path's leaf into the QUARANTINE
        // root. For most items that names a file that is not there (the delete
        // then removes nothing and drops the row, silently orphaning a real
        // delivered file), and for a name a peer chose to collide with a held
        // one it would delete a DIFFERENT item's bytes. Refusing is the only
        // answer that cannot destroy the wrong file.
        if item.state != "quarantined" {
            return Err(CoreError::Protocol(format!(
                "item {item_index} of transfer {} is {:?}, not held back, so it is not held-back's file to delete",
                hex::encode(transfer_id),
                item.state
            )));
        }
        let held =
            Quarantine::new(self.out_dir.join("quarantine")).slot(&transfer_id, &held_leaf(&item)?);
        if let Err(e) = std::fs::remove_file(&held) {
            // NotFound means the goal is already met. Anything else is a real
            // failure the user has to hear about, because reporting a delete
            // that did not happen is the worst possible answer here.
            if e.kind() != std::io::ErrorKind::NotFound {
                // No path in the text, for the reason in `quarantine_report`.
                return Err(CoreError::Transfer(format!(
                    "held-back file for item {item_index} could not be deleted: {:?}",
                    e.kind()
                )));
            }
        }
        // Prune the per-payload directory so a long tail of deleted files leaves
        // no empty tree behind. Best effort: an empty directory is harmless and
        // must not fail the delete the user asked for.
        if let Some(dir) = held.parent() {
            let _ = std::fs::remove_dir(dir);
        }
        self.db.delete_item(&transfer_id, item_index)?;
        self.refresh_held_summary(&transfer_id)?;
        let _ = self.tx.send(EngineEvent::TransferItem {
            transfer_id,
            item_index,
            state: "failed".into(),
            dest_path: None,
        });
        Ok(())
    }

    /// Recompute a transfer's item_count and error text from the item rows that
    /// still exist, so recovering or deleting the last held-back item cannot
    /// leave a summary naming a file the user no longer has.
    fn refresh_held_summary(&self, transfer_id: &[u8; 16]) -> Result<()> {
        if self.db.get_transfer(transfer_id)?.is_none() {
            return Ok(());
        }
        let items = self.db.list_items(transfer_id)?;
        let held = items.iter().filter(|i| i.state == "quarantined").count();
        // F4: with no held item left, no retry follows. The stored receive
        // destinations go.
        if held == 0 {
            self.db
                .delete_setting(&crate::store::transfers::dest_key(transfer_id))?;
        }
        let error = (held > 0).then(|| format!("{held} item(s) quarantined after hash mismatch"));
        self.db
            .update_transfer_summary(transfer_id, items.len() as u32, error.as_deref())
    }

    /// R-T12-7: re-fetch one quarantined item without restarting the transfer.
    ///
    /// PARKED, and kept only so the state transition it performs stays pinned.
    /// It marks the item `pending` and pokes the outbox, and NOTHING consumes
    /// that: `due_outbox` returns outbound rows only, so an inbound transfer has
    /// no row to drain, and the wire protocol has no receiver-initiated
    /// re-fetch message (see `recheck_quarantined_item` for the full
    /// reasoning). A UI button wired to this would move a held-back file into a
    /// state that reads as "being fetched" while nothing fetches it, so no
    /// surface calls it. The user-facing operation is
    /// `recheck_quarantined_item`.
    pub fn retry_item(&self, transfer_id: [u8; 16], item_index: u32) -> Result<()> {
        if let Some(peer) = retry_item_with(&self.db, transfer_id, item_index)? {
            self.outbox.notify_peer_online(peer);
        }
        Ok(())
    }

    /// Called from the accept loop after a successful inbound transfer.
    /// Returns the row and a flag. The flag is true on the first application
    /// of this `payload_id`, and when a re-send adds a path to the row. A
    /// duplicate writes no row.
    fn record_inbox(
        db: &Db,
        manifest: &Manifest,
        saved_paths: &[String],
    ) -> Result<(InboxRow, bool)> {
        let summary = match manifest.kind {
            PayloadKind::Text => manifest
                .items
                .first()
                .and_then(|i| i.text.clone())
                .unwrap_or_default(),
            _ => format!("{} file(s)", manifest.binary_items().count()),
        };
        let row = InboxRow {
            id: manifest.payload_id,
            transfer_id: manifest.payload_id,
            peer_device_id: manifest.sender.device_id,
            kind: format!("{:?}", manifest.kind).to_lowercase(),
            item_count: manifest.items.len() as u32,
            summary,
            received_at: crate::manifest::now_ms() as i64 / 1000,
            // The destinations the receiver ACTUALLY created, harvested from
            // the TransferItem events receive_transfer already emits -- not a
            // recomputation from the manifest, which would name the final path
            // of an item that was remapped into quarantine.
            saved_paths: json_string_array(saved_paths),
            group_roots: Vec::new(),
            share: None,
            batch: None,
        };
        // The roots are read now, before any move. The UI gets them in the
        // event. A later list_inbox reads the paths after the move.
        // This data is extra. An error here must not lose the inbox row.
        let roots = crate::store::inbox::group_roots(db, &row.transfer_id).unwrap_or_else(|e| {
            tracing::warn!(
                payload = %short_id(&row.id),
                error = %e,
                "record_inbox: folder roots not read; the row has none"
            );
            Vec::new()
        });
        // The tag is computed here from the manifest. It is not stored. Only
        // the event row carries it.
        let (share, batch) = match crate::manifest::parse_tag(&manifest.items) {
            Some((share, k, m)) => (Some(share), Some(format!("{k}/{m}"))),
            None => (None, None),
        };
        if db.add_inbox_once(&row)? {
            return Ok((
                InboxRow {
                    group_roots: roots,
                    share,
                    batch,
                    ..row
                },
                true,
            ));
        }
        // A re-send repaired a held file. Its new path goes into the existing
        // row, and the caller tells the UI. A true duplicate has no new path.
        match db.merge_inbox_paths(&row.id, saved_paths)? {
            Some(merged) => Ok((
                InboxRow {
                    group_roots: roots,
                    share,
                    batch,
                    ..merged
                },
                true,
            )),
            None => Ok((
                InboxRow {
                    group_roots: roots,
                    share,
                    batch,
                    ..row
                },
                false,
            )),
        }
    }

    /// Applies an inbound payload once. A duplicate delivery is acknowledged
    /// but not re-applied. Returns true only on the first application.
    pub async fn apply_inbound_once(&self, r: &InboxRow) -> Result<bool> {
        let first = self.db.add_inbox_once(r)?;
        if first {
            let _ = self.tx.send(EngineEvent::TransferDone {
                transfer_id: r.transfer_id,
            });
        } else {
            tracing::info!(payload = %short_id(&r.id), "duplicate payload delivery ignored");
        }
        Ok(first)
    }

    /// Called by the accept loop for every inbound connection.
    #[allow(clippy::too_many_arguments)] // pending_pairing + code_slot are the two pairing slots
    #[tracing::instrument(name = "inbound", skip_all, fields(peer = tracing::field::Empty))]
    pub(crate) async fn handle_inbound(
        identity: &Identity,
        db: &Db,
        out_dir: &Path,
        profile: &Mutex<Profile>,
        pending_pairing: &Mutex<Option<PendingPairing>>,
        code_slot: &Mutex<CodeSlot>,
        pairing_tx: &mpsc::Sender<(String, [u8; 16])>,
        tx: &broadcast::Sender<EngineEvent>,
        devices: &SharedDevices,
        peer_versions: &PeerVersions,
        confirm_required: bool,
        conn: &mut Connection<tokio::net::TcpStream>,
        // The host's bound address. The code branch reuses `send_listen_addr`
        // to send its display name, and that frame needs a dialable address
        // from this port.
        bound: SocketAddr,
        // R42e: kept in the signature for the accept loop, but no longer
        // stored. See `read_listen_addr`: the source port of a pairing socket
        // is closed when the handshake ends and is not a dialable address.
        _peer_addr: SocketAddr,
    ) -> Result<()> {
        let hello = read_hello(conn).await?;
        tracing::Span::current()
            .record("peer", tracing::field::display(short_id(&hello.device_id)));
        // Read the name INSIDE the lock and copy it: a rename swaps the whole
        // Profile, and a pairing bundle answered with a stale name would show
        // the peer a name this device no longer advertises.
        let local = PairingBundle::new(
            identity.public(),
            profile.lock().await.resolved_name.clone(),
        );
        // Manual-code pairing: no QR bundle was offered, so the peer's identity
        // arrives in-band and is authenticated by the SPAKE2-mixed prologue.
        //
        // The slot is INSPECTED here, and an attempt is charged only after the
        // peer proved its identity binding, like the QR arm below.
        //
        // A code must NOT hijack a transfer from a peer this device already
        // trusts. An ordinary transfer looks like a pairing dial up to the
        // first frame after the Hello, so the code branch would read that frame
        // as an identity, fail, and kill the transfer. The QR OPEN arm makes
        // the same distinction for the same reason: a trusted row means "this
        // is a transfer" when the Hello does not ask to pair. Only a device
        // that SAYS it is pairing (`Hello::pairing`) still reaches the code, so
        // a device that lost its side can pair again.
        let armed = code_slot.lock().await.armed.is_some();
        if armed && !(db.is_trusted(&hello.device_id) && !hello.pair) {
            let peer_public = read_identity_public(conn).await?;
            if hello.device_id != peer_public.device_id {
                return Err(CoreError::Protocol(
                    "code pairing hello device mismatch".into(),
                ));
            }
            if !verify_static_binding(
                &peer_public.ed25519,
                &peer_public.x25519,
                &peer_public.static_sig,
            ) {
                return Err(CoreError::Protocol(
                    "code pairing peer identity binding failed".into(),
                ));
            }
            // RESERVE, in one critical section. This rechecks the TTL and
            // charges the attempt. A peer that fails above charges nothing, but
            // that check only proves the peer's own keys agree. Any LAN host
            // can mint a fresh valid identity for each try and spend all three
            // (R3 accepts this denial of service).
            let (code, generation) = {
                let mut slot = code_slot.lock().await;
                match reserve(&mut slot, std::time::Instant::now()) {
                    Reserve::Code { code, generation } => (code, generation),
                    Reserve::Empty => {
                        return Err(CoreError::Protocol("pairing code already used".into()))
                    }
                    Reserve::Expired => {
                        return Err(CoreError::Protocol("pairing code expired".into()))
                    }
                    Reserve::Exhausted => {
                        return Err(CoreError::Protocol("pairing code used up".into()))
                    }
                }
            };
            // Everything past the reservation runs in one block, so a failure
            // on ANY path can settle the charged try. Only a pair() failure used
            // to settle, so a commit failure on the last try left the slot
            // Armed with no tries left and never reported Exhausted.
            let outcome = async {
                conn.send(
                    0,
                    RecordType::Control,
                    Bytes::from(identity.public().to_cbor()?),
                )
                .await?;
                let name = hex::encode(peer_public.device_id);
                let expected = PairingBundle::new(peer_public, name);
                let (mut pairing, sas) = crate::pairing::pair(
                    conn,
                    identity,
                    &local,
                    &expected,
                    false,
                    PairMode::Code,
                    Some(&code),
                )
                .await?;
                // R42e: the address to store is the one the joiner ADVERTISED,
                // not `peer_addr`. `peer_addr` is the source port of a socket the
                // joiner closes as soon as pairing ends, so storing it produced a
                // peer that refused every connection. `None` when the joiner did
                // not send one: discovery then owns the address, as before.
                let announced = Self::read_listen_addr(conn).await;
                let advertised = announced.as_ref().and_then(|l| l.addr);
                // The code joiner holds our identity and no name, so send our
                // display name. This frame is code-only: the QR arm sends no
                // identity and never reaches here. Order, so neither side
                // blocks: the host reads the joiner frame first and then sends
                // this one, and the joiner sends its frame first and then reads.
                Self::send_listen_addr(conn, bound, &local.name).await;
                apply_announced_name(&mut pairing, announced);
                Self::commit_pairing(
                    db,
                    &pairing,
                    tx,
                    advertised.map(|a| (devices, a)),
                    confirm_required,
                )
                .await?;
                // End the reservation in its own block, so the guard drops
                // before the send below. The channel holds 8 items, so a full
                // channel would block the send with the lock held, and every
                // later status read, cancel, or inbound connection would stall.
                {
                    let mut slot = code_slot.lock().await;
                    if slot.armed.as_ref().map(|a| a.generation) == Some(generation) {
                        slot.armed = None;
                        // A success is not a dead code, so no end reason.
                        slot.end = None;
                    }
                }
                let _ = pairing_tx.send((sas, pairing.peer_device_id)).await;
                Ok(())
            }
            .await;
            if outcome.is_err() {
                let mut slot = code_slot.lock().await;
                settle_after_try(&mut slot, generation);
            }
            return outcome;
        }
        // The arm is a SINGLE slot, so it must not be consumed by a connection
        // that turns out not to be a pairing dial. Every inbound connection
        // reaches here -- an ordinary TRANSFER from an already-paired peer
        // looks exactly like a pairing dial up to the first frame after the
        // Hello -- so this INSPECTS a clone and only `take()`s the real slot
        // once the peer has actually been identified. Before this, `take()`
        // came first: any stray LAN connection burned the arm, the host's QR
        // kept rendering, and the genuine joiner was refused with no visible
        // cause.
        //
        // An EXPLICIT arm outranks "already paired": the arm names a bundle, so
        // the hello is compared against it (`expect_hello_matches_arm`) and a
        // match is a pairing even when a row already exists -- a host re-arming
        // for a device it has paired before must not have that re-pair routed
        // into the transfer handshake. Only the OPEN arm is ambiguous, and it
        // is the one that reads an in-band identity a transfer never sends: for
        // it alone does a pairing row mean "this is a transfer", which is what
        // makes the reviewer's probe pass rather than merely survive. An arm
        // clone is cheap and nothing is consumed until the peer is identified.
        let pending = match pending_pairing.lock().await.clone() {
            // The store is consulted ONLY for the open arm, and a failure to
            // read it is NOT fatal: this runs before the handshake, and the
            // joiner is waiting on the far end of a socket that would simply
            // close. `pairing_done_is_not_emitted_when_the_pairing_row_fails_to
            // persist` makes the store unusable on purpose to prove the commit
            // ordering, and a routing decision must not be what breaks it. An
            // unreadable store answers `false`, so the open arm is offered the
            // connection and the failure lands where it belongs -- in the
            // commit, after the handshake.
            // Only a LIVE pairing means "this is a transfer". A revoked row
            // stays in the table, and its owner must be able to pair again.
            //
            // A trusted device that says it is PAIRING (`Hello::pairing`) is
            // not a transfer either. The user of this host showed the QR on
            // purpose, and a device that lost its side of the pairing (a
            // reinstall, a wiped app) must be able to scan it. A device id is
            // the hash of the identity key, so only the device that holds the
            // key can claim a trusted id, and the new pairing still waits for
            // the numbers to be compared when the gate is on. A Hello from a
            // version without the flag reads as a transfer, as before.
            Some(p) if p.arm == PendingArm::Open => {
                if db.is_trusted(&hello.device_id) && !hello.pair {
                    None
                } else {
                    Some(p)
                }
            }
            other => other,
        };
        if let Some(pending) = pending {
            let mode = pending.mode;
            let code = pending.code;
            // The peer bundle the Noise prologue is built from. On the open arm
            // it arrives IN-BAND, exactly as on the manual-code path above,
            // because the host has none and XX needs the peer's static before
            // the first handshake message.
            //
            // VERSION SKEW (accepted, fails CLOSED): an open-armed host
            // requires a joiner new enough to send that in-band identity. An
            // OLDER joiner sends no such frame, so `read_identity_public`
            // either waits for it or misparses the SPAKE2 bytes that arrive
            // instead, and the pairing is REFUSED. It is never trusted on a
            // guess: `Pairing::state` only ever becomes "trusted" after
            // `pair` returns Ok, so the failure mode is a refused pairing, not
            // a wrong one. The mirror image is safe and needs no handling --
            // an OLD host's Expected path never reads the extra frame,
            // `recv_handshake` loops past non-Handshake records, and the
            // in-band identity is simply buffered and ignored. No capability
            // flag is added for this; a refused pairing IS the behaviour.
            let expected = match pending.arm {
                PendingArm::Expected(bundle) => {
                    expect_hello_matches_arm(bundle.identity.device_id, hello.device_id)?;
                    bundle
                }
                PendingArm::Open => {
                    let peer_public = read_identity_public(conn).await?;
                    expect_open_hello_matches_identity(hello.device_id, peer_public.device_id)?;
                    // DELIBERATELY REDUNDANT with the identical check
                    // `pairing::pair` performs on this same IdentityPublic as
                    // its very first action. It is kept because this is a
                    // trust boundary and defence in depth here costs one call;
                    // it is NOT what protects the user. `pair` is.
                    if !verify_static_binding(
                        &peer_public.ed25519,
                        &peer_public.x25519,
                        &peer_public.static_sig,
                    ) {
                        return Err(CoreError::Protocol(
                            "open-arm peer identity binding failed".into(),
                        ));
                    }
                    let name = hex::encode(peer_public.device_id);
                    PairingBundle::new(peer_public, name)
                }
            };
            // The peer is identified and consistent with the arm, so THIS is
            // the pairing connection: consume the one-shot slot now. Finding it
            // already gone means a second joiner raced the first through the
            // clone-inspect above -- that loser is refused with a clear error
            // rather than silently falling through to the transfer path.
            if pending_pairing.lock().await.take().is_none() {
                return Err(CoreError::Protocol(
                    "pairing arm already consumed by another joiner".into(),
                ));
            }
            let (mut pairing, sas) = crate::pairing::pair(
                conn,
                identity,
                &local,
                &expected,
                false,
                mode,
                code.as_deref(),
            )
            .await?;
            // R42e, same argument as the code branch above.
            let announced = Self::read_listen_addr(conn).await;
            let advertised = announced.as_ref().and_then(|l| l.addr);
            if let Some(name) = announced.and_then(|l| l.name).and_then(clean_peer_name) {
                pairing.label = Some(name);
            }
            Self::commit_pairing(
                db,
                &pairing,
                tx,
                advertised.map(|a| (devices, a)),
                confirm_required,
            )
            .await?;
            let _ = pairing_tx.send((sas, pairing.peer_device_id)).await;
            return Ok(());
        }
        // Not a pairing dial, so this is the transfer path and the next step
        // builds the Noise prologue inside `recv_secure_transfer`. A revoked
        // peer is refused HERE, before that prologue, and before the pairing
        // row is even read for its static key. The pairing arms above are
        // deliberately allowed through: revoking stops Send, and the UI then
        // offers Pair again, so a revoked peer must be able to re-pair.
        Self::refuse_revoked(db, &hello.device_id)?;
        let pairing = db
            .get_pairing(&hello.device_id)?
            .filter(|p| p.state == "trusted")
            .ok_or_else(|| CoreError::Protocol("unpaired inbound connection".into()))?;
        let static_secret = zeroize::Zeroizing::new(identity.static_secret().to_bytes());
        // B3: the destinations the receiver actually created, read off the item
        // events as they are emitted. `on_item` is called synchronously by
        // receive_transfer on this task and the borrow ends when it returns, so
        // by the time recv_secure_transfer hands back the manifest the vec is
        // complete -- no lock, no channel, no await point in between.
        let mut saved_paths: Vec<String> = Vec::new();
        // The receiver knows the total after it parses the manifest, so the
        // gate is built on the first progress call (P4 Task 12).
        let mut progress_gate: Option<ProgressGate> = None;
        // R6: the real Db, not None -- inbound transfers are persisted so the
        // NACK-driven resume path (bitmaps, quarantine rows) is reachable.
        match recv_secure_transfer(
            conn,
            &static_secret,
            &pairing.static_dh_pub,
            Some(hello.device_id),
            out_dir,
            Some(db),
            |id, written, total, initial, credited| {
                // 3.1: a duplicate payload (payload_seen) writes no row, so it
                // must also write no bytes_done and send no event. The receiver
                // flags it with `credited == false`.
                if !credited {
                    return;
                }
                let g = progress_gate.get_or_insert_with(|| {
                    ProgressGate::new(initial, total, PROGRESS_INTERVAL, std::time::Instant::now())
                });
                if let Some((done, total)) = g.add(written, std::time::Instant::now()) {
                    // The stored value follows the events, exactly as on the
                    // send side. The receiver wrote its row before the first
                    // chunk, so the UPDATE matches it.
                    let _ = db.set_bytes_done(&id, done);
                    let _ = tx.send(EngineEvent::TransferProgress {
                        transfer_id: id,
                        bytes_done: done,
                        bytes_total: total,
                    });
                }
            },
            |ev| {
                if let EngineEvent::TransferItem {
                    dest_path: Some(p),
                    state,
                    ..
                } = &ev
                {
                    // A quarantined item has a dest_path too (the HELD path).
                    // The platform moves and saves what this list names, and
                    // a corrupt file must reach neither.
                    if state == "done" {
                        saved_paths.push(p.clone());
                    }
                }
                let _ = tx.send(ev);
            },
        )
        .await
        {
            Ok(manifest) => {
                // C1 order: the inbox event goes FIRST. A `transfer.done`
                // handler that refetches the inbox must not be able to run
                // before the row it is about to refetch exists, and a
                // broadcast receiver sees these in send order. If the row
                // cannot be written there is no entry to report, so only the
                // warn! survives -- no event for a row that does not exist.
                // A re-delivered payload_id does not write a second row, so it
                // must not emit a second InboxReceived event. The transfer.done
                // event still goes out: the receiver did finish this delivery.
                match Self::record_inbox(db, &manifest, &saved_paths) {
                    Ok((row, true)) => {
                        let _ = tx.send(EngineEvent::InboxReceived(row));
                    }
                    Ok((row, false)) => tracing::info!(
                        payload = %short_id(&row.id),
                        "duplicate payload delivery; inbox row unchanged"
                    ),
                    Err(e) => tracing::warn!("failed to record inbox row: {e}"),
                }
                let _ = tx.send(EngineEvent::TransferDone {
                    transfer_id: manifest.payload_id,
                });
                Ok(())
            }
            // The peer unpaired this device. It is not a failed transfer: revoke
            // our side of the pairing and tell the UI.
            Err(CoreError::PeerUnpaired) => {
                Self::revoke_remote(db, devices, peer_versions, tx, hello.device_id).await?;
                Ok(())
            }
            Err(e) => {
                let _ = tx.send(EngineEvent::TransferFailed {
                    transfer_id: [0u8; 16],
                    error: e.to_string(),
                });
                Err(e)
            }
        }
    }

    pub async fn shutdown(&self) -> Result<()> {
        self.accept_task.abort();
        self.discovery_task.abort();
        self.presence_task.abort();
        self.announce_task.abort();
        self.heartbeat_task.abort();
        // B4: the outbox worker ticks every 5s and holds an Arc<Db> and the
        // session registry. Without this it kept draining rows for an engine
        // that is no longer serving anyone -- the last unreached production
        // caller of OutboxWorker::shutdown.
        self.outbox.shutdown();
        // The advertiser moved into the profile lock, so it is stopped through
        // it. A poisoned lock cannot happen on a tokio Mutex, so the expect is
        // unreachable rather than a recovery path.
        self.profile.lock().await.advertiser.stop();
        self.browser.stop();
        Ok(())
    }
}

async fn read_hello(conn: &mut Connection<tokio::net::TcpStream>) -> Result<Hello> {
    loop {
        match conn.recv().await? {
            Some(f) if f.kind == RecordType::Control => return Hello::from_cbor(&f.body),
            Some(_) => continue,
            None => return Err(CoreError::Protocol("closed before hello".into())),
        }
    }
}

/// A peer names itself in the post-pairing frame, so the text is untrusted
/// display data: control characters go, and the length is capped.
fn clean_peer_name(raw: String) -> Option<String> {
    let name: String = raw.chars().filter(|c| !c.is_control()).collect();
    let name: String = name.trim().chars().take(64).collect();
    (!name.is_empty()).then_some(name)
}

/// The joiner and the host learn the peer display name from the same
/// post-pairing frame. A clean name becomes the pairing label. An absent or
/// empty name keeps the label that `pair` chose, which is the hex device id.
fn apply_announced_name(pairing: &mut Pairing, announced: Option<ListenAddr>) {
    if let Some(name) = announced.and_then(|l| l.name).and_then(clean_peer_name) {
        pairing.label = Some(name);
    }
}

/// Build the post-pairing frame. The address is optional: a sender with no LAN
/// interface sends no address, but it still sends its display name. The
/// receiver uses the address when it is present, and keeps discovery when it is
/// absent. The name never depends on the address.
fn listen_addr_frame(addr: Option<SocketAddr>, name: &str) -> ListenAddr {
    ListenAddr {
        addr,
        name: Some(name.to_owned()),
    }
}

/// The Expected-arm guard: the Hello the peer opened with must name the very
/// device the arm was matched to. Split out of `handle_inbound` so it can be
/// pinned by a test -- the integration probe could not reach it, because a
/// mismatched dialer also builds its Noise prologue from the WRONG bundle and
/// so fails the handshake first, for a different reason, with the guard never
/// reached. This is the only implementation of the check.
fn expect_hello_matches_arm(arm_device_id: [u8; 16], hello_device_id: [u8; 16]) -> Result<()> {
    if hello_device_id != arm_device_id {
        return Err(CoreError::Protocol("pairing hello device mismatch".into()));
    }
    Ok(())
}

/// The Open-arm guard: the peer claims an identity IN-BAND, and the Hello it
/// opened with must name that same device -- otherwise one frame is signed for
/// a device id the other is not. Split out for the same reason as above; this
/// is the only implementation of the check.
fn expect_open_hello_matches_identity(
    hello_device_id: [u8; 16],
    peer_device_id: [u8; 16],
) -> Result<()> {
    if hello_device_id != peer_device_id {
        return Err(CoreError::Protocol("open-arm hello device mismatch".into()));
    }
    Ok(())
}

/// A long-lived per-peer session is not free: it holds a TCP socket, a Noise
/// session (with rekey state) and a replay window for as long as the peer stays
/// in the map. 5 minutes of no sends is enough that the next send re-handshakes
/// in a few ms on a LAN.
const SESSION_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// Send a manifest and its staged/binary paths over the peer's registry session.
///
/// Both `Engine::send_secure` and the outbox drain land here, so a direct send
/// and a drained send share one connection. R-T11-10: a send error drops the
/// session and retries exactly ONCE through `get_or_connect`, which re-dials.
/// One retry, not a loop -- an unbounded reconnect loop against a peer that
/// refuses connections is a DoS.
/// The engine reports progress at most once per this interval, plus one final
/// event for the last chunk. Without the gate, every 1 MiB chunk would cross
/// the FFI or the IPC boundary.
pub(crate) const PROGRESS_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);

/// Accumulates chunk lengths and decides when a progress event is due. The
/// clock is passed in, so a test drives it without sleeping.
pub(crate) struct ProgressGate {
    done: u64,
    total: u64,
    last: std::time::Instant,
    interval: std::time::Duration,
}

impl ProgressGate {
    /// `initial` is the bytes already done when this gate starts: the bytes a
    /// resumed receive already HOLDS, else 0. Without it a resume that skips
    /// chunks grows only by the new bytes and never reaches 100%.
    pub(crate) fn new(
        initial: u64,
        total: u64,
        interval: std::time::Duration,
        now: std::time::Instant,
    ) -> Self {
        Self {
            done: initial.min(total),
            total,
            last: now,
            interval,
        }
    }

    /// Add one chunk length. Returns the new (done, total) when an event is
    /// due. A zero total never reports: a text payload moves no bytes.
    pub(crate) fn add(&mut self, delta: u64, now: std::time::Instant) -> Option<(u64, u64)> {
        // Cap at the total: a resume already seeded with bytes the receiver
        // holds must not overshoot the end of the bar.
        self.done = (self.done + delta).min(self.total);
        if self.total == 0 {
            return None;
        }
        if self.done >= self.total || now.duration_since(self.last) >= self.interval {
            self.last = now;
            Some((self.done, self.total))
        } else {
            None
        }
    }
}

/// `resume` is the time to wait for the receiver's `ResumeMsg`, or `None` for
/// a peer that does not send one (see `transfer::resume_wait`).
async fn send_secure_with<T: crate::net::FrameTransport + Send>(
    sessions: &SharedSessions<T>,
    peer_device_id: [u8; 16],
    manifest: &Manifest,
    paths: &[Option<PathBuf>],
    tx: &broadcast::Sender<EngineEvent>,
    db: &Db,
    resume: Option<std::time::Duration>,
) -> Result<()> {
    let handle = SessionRegistry::get_or_connect(sessions, peer_device_id).await?;
    match send_on_session(&handle, manifest, paths, tx, db, resume).await {
        Ok(()) => return Ok(()),
        // B4: a hash mismatch is a PERMANENT verdict on bytes the receiver
        // already holds, so the retry below cannot change it -- it would upload
        // the whole payload a second time to earn the identical answer.
        Err(e @ CoreError::Quarantined { .. }) => return Err(e),
        Err(_) => {}
    }
    // A version 101 receiver names the chunks that it still lacks, so this
    // second attempt sends only those. A version 100 peer gets every chunk.
    sessions.lock().await.remove(&peer_device_id);
    let handle = SessionRegistry::get_or_connect(sessions, peer_device_id).await?;
    send_on_session(&handle, manifest, paths, tx, db, resume).await?;
    Ok(())
}

/// One send over an existing session, holding the session lock for the whole
/// transfer (a session multiplexes one transfer at a time). A failure marks the
/// session broken so nobody reuses the half-written connection.
async fn send_on_session<T: crate::net::FrameTransport + Send>(
    handle: &crate::session::SessionHandle<T>,
    manifest: &Manifest,
    paths: &[Option<PathBuf>],
    tx: &broadcast::Sender<EngineEvent>,
    db: &Db,
    resume: Option<std::time::Duration>,
) -> Result<()> {
    let mut s = handle.lock().await;
    let transfer_id = manifest.payload_id;
    // The same sum the receiver writes to the row. One sum, not a second one.
    let total: u64 = manifest.binary_items().filter_map(|i| i.size).sum();
    let mut gate = ProgressGate::new(0, total, PROGRESS_INTERVAL, std::time::Instant::now());
    // The session handshake is done, and no chunk is sent yet. The receiver
    // writes `active` on its own row at this point too. Only a waiting row
    // moves: a canceled, done, or failed row keeps its state. A direct send
    // may have no row, and then the UPDATE matches nothing. A failed attempt
    // settles the row: the drain writes paused or failed, `Engine::send_secure`
    // writes failed, and a start resets a killed send to queued.
    let _ = db.set_transfer_state_from(&transfer_id, &["queued", "paused"], "active");
    // The row has the session now, so its delivery clock starts here (spec
    // section 15). The wait for the session lock above does not use the 30
    // minutes. A paused row keeps its old clock. A direct send has no outbox
    // row, and then the UPDATE matches nothing.
    let _ = db.start_outbox_clock(&transfer_id, crate::manifest::now_ms() as i64 / 1000);
    // An earlier attempt counted the bytes it wrote into the socket. The
    // receiver holds whole chunks only, so a resume can start lower. The
    // reported value never goes below the stored value. The cap keeps it at
    // or below the total.
    let floor = db
        .get_transfer(&transfer_id)
        .ok()
        .flatten()
        .map_or(0, |r| r.bytes_done)
        .min(total);
    // On a resume, the first progress value is the bytes that the receiver
    // already holds. So the bar starts there and not at 0.
    let r = crate::transfer::send_transfer_resuming(&mut s.conn, manifest, paths, resume, |n| {
        if let Some((done, total)) = gate.add(n, std::time::Instant::now()) {
            let done = done.max(floor);
            // The stored value follows the events. This is an ABSOLUTE write,
            // because a retry starts again from the held bytes and a delta
            // would overshoot. A direct send may have no row, and then the
            // UPDATE matches nothing.
            let _ = db.set_bytes_done(&transfer_id, done);
            let _ = tx.send(EngineEvent::TransferProgress {
                transfer_id,
                bytes_done: done,
                bytes_total: total,
            });
        }
    })
    .await;
    // touch on BOTH paths: `last_used` means "last attempted", which is what
    // eviction wants -- a repeatedly-failing peer must not keep a stale
    // last_used and pin the session past its idle timeout.
    s.touch();
    if r.is_err() {
        s.mark_broken();
    }
    r
}

/// What the outbox drain closure needs; the closure itself is a plain `Fn`, so
/// the per-row state is cloned into a task per row.
struct DrainCtx<T = TcpConn> {
    db: Arc<Db>,
    staging: Arc<Staging>,
    /// The engine broadcast sender, so a drained send reports progress exactly
    /// like a direct send does.
    tx: broadcast::Sender<EngineEvent>,
    /// R-T11-12: the SAME sessions the Engine holds, so a drained send reuses
    /// (and re-dials) the same per-peer connection a direct send would.
    sessions: SharedSessions<T>,
    /// A weak handle to the outbox worker. The drain wakes the worker when the
    /// row ends in `done`, so the next due row starts at once (the batch gap).
    wake: mpsc::WeakSender<DrainTrigger>,
    /// The shared trace buffer. The drain records success and failure here.
    observability: Arc<Observability>,
    /// The announced protocol version of each peer, for the resume wait.
    peer_versions: PeerVersions,
}

/// The send path gives up a TCP connect after this time. Every dial uses it
/// (spec section 16, user ruling of 2026-11-17). A LAN connect takes under
/// 100 ms, and a stale port must not hold an attempt for long.
pub(crate) const SEND_CONNECT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(3);

/// A send fails for good this many seconds after its first dial (spec section
/// 2). The outbox column `first_dial_at` holds the first dial: the time the
/// row first got the session of its peer, or the time of its first attempt
/// that failed before it got a session. A row that waits for the session of
/// its peer does not use the time (spec section 15).
pub(crate) const DELIVERY_LIMIT_SECS: i64 = 1_800;

/// The error text of a send that reached the delivery limit.
const DELIVERY_LIMIT_ERROR: &str = "Not delivered after 30 minutes";

/// True when a failed attempt writes its log line. A retry waits at least
/// `RETRY_WAIT_SECS`, so one line for each 15 attempts is at most one line
/// for each 30 s of one row. The first attempt always logs.
fn retry_log_due(attempts: u32) -> bool {
    const EVERY: u32 = (30 / crate::store::outbox::RETRY_WAIT_SECS) as u32;
    attempts.is_multiple_of(EVERY)
}

/// R-T10-3: the UPDATEs in cancel/retry match zero rows for an unknown id, so
/// without this guard both would silently 'succeed' on garbage.
pub fn require_outbox(db: &Db, transfer_id: &[u8; 16]) -> Result<OutboxRow> {
    db.get_outbox(transfer_id)?.ok_or_else(|| {
        CoreError::Protocol(format!(
            "no outbox row for transfer {}",
            hex::encode(transfer_id)
        ))
    })
}

pub fn cancel_with(db: &Db, staging: &Staging, transfer_id: [u8; 16]) -> Result<()> {
    // R-T10-3: every UPDATE below matches zero rows for an unknown id, so
    // without this guard cancel would report success for a row that does not
    // exist. The guard is load-bearing, not defensive noise.
    let row = require_outbox(db, &transfer_id)?;
    // One guarded UPDATE claims a `pending`, `sending`, or `failed` row as
    // `canceled` (F5, item B). The staged files go only after this claim.
    // Before this a cancel of a pending row left the row `failed`, and a
    // later Retry re-armed a row with no staged files. A drain that runs now
    // loses each of its settle guards, so it ends with no state write.
    // B2: a row that is already `done` or `awaiting_ack` is not claimed. The
    // outbox is then the authority, and the transfers row keeps its state.
    // A row in `awaiting_ack` can still fail, so its staged copy stays. The
    // drain already deleted the staged copy of a `done` row.
    if !db.cancel_outbox(&transfer_id)? {
        return Ok(());
    }
    // "canceled" is spec 4.2's transfers.state enum (ONE 'l'), not the
    // brief's "cancelled"; do not "fix" it back.
    db.set_transfer_state(&transfer_id, "canceled")?;
    // F4: a cancel ends the payload, so its stored receive destinations go.
    // Only an outbound id can match here, because cancel reads the outbox.
    db.delete_setting(&crate::store::transfers::dest_key(&row.payload_id))?;
    staging.cleanup(&row.payload_id)
}

/// Returns the peer to notify, if the row was actually re-armed.
pub fn retry_with(db: &Db, transfer_id: [u8; 16]) -> Result<Option<[u8; 16]>> {
    // R-T10-3, same reasoning as cancel_with.
    let row = require_outbox(db, &transfer_id)?;
    if !db.retry_outbox_now(&transfer_id)? {
        return Ok(None);
    }
    // "queued" is spec 4.2's transfers.state for a re-armed send; "pending"
    // is outbox vocabulary and is not a member of that enum.
    db.set_transfer_state(&transfer_id, "queued")?;
    // A user Retry is a fresh send, so the send floor starts at 0. A drain
    // backoff re-attempt is a resume and keeps the stored value.
    db.set_bytes_done(&transfer_id, 0)?;
    Ok(Some(row.peer_device_id))
}

/// Returns the peer to notify, if the item was found and re-armed.
/// R-T12-7: Db::set_item_state matches zero rows for an unknown
/// (transfer_id, item_index), so both rows are checked explicitly first --
/// otherwise Retry on garbage returns Ok(()) and silently does nothing.
pub fn retry_item_with(
    db: &Db,
    transfer_id: [u8; 16],
    item_index: u32,
) -> Result<Option<[u8; 16]>> {
    let row = db.get_transfer(&transfer_id)?.ok_or_else(|| {
        CoreError::Protocol(format!(
            "no transfer {} to retry an item of",
            hex::encode(transfer_id)
        ))
    })?;
    db.get_item(&transfer_id, item_index)?.ok_or_else(|| {
        CoreError::Protocol(format!(
            "no item {item_index} on transfer {}",
            hex::encode(transfer_id)
        ))
    })?;
    // "pending" is the re-armed item state; transfers.state is a different
    // enum (see retry_with) and is deliberately NOT touched here.
    db.set_item_state(&transfer_id, item_index, "pending")?;
    Ok(Some(row.peer_device_id))
}

/// The item row a quarantine action names, or an error naming what is missing.
///
/// Both the UPDATEs these actions follow match ZERO rows for an unknown
/// (transfer_id, item_index), so without this guard "Check it again" on a
/// transfer the user no longer has would report success and do nothing. Same
/// reasoning as `require_outbox`, and the reason this reads the row first
/// rather than trusting the write's affected-row count.
pub fn require_item(
    db: &Db,
    transfer_id: [u8; 16],
    item_index: u32,
) -> Result<crate::store::transfers::ItemRow> {
    db.get_transfer(&transfer_id)?.ok_or_else(|| {
        CoreError::Protocol(format!(
            "no transfer {} to act on an item of",
            hex::encode(transfer_id)
        ))
    })?;
    db.get_item(&transfer_id, item_index)?.ok_or_else(|| {
        CoreError::Protocol(format!(
            "no item {item_index} on transfer {}",
            hex::encode(transfer_id)
        ))
    })
}

/// The name that identifies an item's quarantine slot.
///
/// A quarantined item's `dest_path` is the HELD path, and `Quarantine::slot`
/// takes a NAME and appends it under `<root>/<hex payload_id>/`. So the leaf has
/// to be recovered from whichever of the two recorded strings is present:
/// `dest_path` first, because that is what the receiver wrote for this exact
/// outcome, and `name` as the fallback for a row persisted before dest_path
/// was recorded. Only the LAST component is ever used, so a stored path with a
/// traversal prefix cannot escape the quarantine root. `slot` applies the same
/// reduction independently; this one keeps the caller honest about passing a
/// name rather than a path.
fn held_leaf(item: &crate::store::transfers::ItemRow) -> Result<String> {
    let from_path = item
        .dest_path
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty());
    match from_path.or(item.name.as_deref()) {
        Some(n) => Ok(n.to_owned()),
        None => Err(CoreError::Protocol(format!(
            "item {} has no recorded name to look it up by",
            item.item_index
        ))),
    }
}

/// True when a row with this first dial reached the delivery limit at `now`.
/// `first_dial_at` is untrusted data from the database, so the subtraction
/// saturates. `None` and a `now` before the first dial never expire.
fn delivery_expired(now: i64, first_dial_at: Option<i64>) -> bool {
    first_dial_at.is_some_and(|t| now.saturating_sub(t) >= DELIVERY_LIMIT_SECS)
}

/// Wait and retry, or give up. The one decision the retry path makes.
/// Returns the transfers.state the row should now show: `paused` while it is
/// still retrying (B2 -- a row in its retry wait is not terminal, and 'failed'
/// would be indistinguishable from the give-up) and `failed` once it gave up.
///
/// The row gives up when `now` is `DELIVERY_LIMIT_SECS` or more after
/// `first_dial_at`. The subtraction saturates. A `now` before `first_dial_at`
/// (the clock jumped back) and a `first_dial_at` of `None` never give up.
///
/// `None` means the outbox transition LOST its guard -- the row was canceled
/// or settled by someone else while this drain was in flight -- so there is no
/// transfers write to make. Returning the state anyway is what relabelled a
/// canceled share `paused` FOREVER, because its outbox row is terminal and is
/// never re-pended.
fn settle_failed_attempt(
    db: &Db,
    id: &[u8; 16],
    now: i64,
    jitter: u64,
    first_dial_at: Option<i64>,
    obs: Option<&Observability>,
) -> Result<Option<&'static str>> {
    let state = if delivery_expired(now, first_dial_at) {
        let won = db.mark_outbox_terminal_failed(id, DELIVERY_LIMIT_ERROR)?;
        won.then_some("failed")
    } else {
        let won = db.mark_outbox_failed(id, now, jitter)?;
        won.then_some("paused")
    };
    // Record only when this drain still owned the row, so a lost guard (a
    // cancel or a settle by another worker) does not read as a real failure.
    if let (Some(obs), Some(state)) = (obs, state) {
        obs.record(TraceLine {
            at_ms: crate::manifest::now_ms(),
            level: "WARN".into(),
            target: "outbox".into(),
            message: format!("drain attempt for {} settled {}", hex::encode(id), state),
        });
    }
    Ok(state)
}

/// Rebuild a queued send from its row and push it, then settle the row state.
async fn drain_outbox_row<T: crate::net::FrameTransport + Send + 'static>(
    ctx: DrainCtx<T>,
    row: OutboxRow,
) {
    let db = &ctx.db;
    let retry = |jitter: u64| {
        // R-T10-5: limit the retries. Without this a permanently unreachable
        // peer (or a permanently bad file) retries forever and never leaves
        // 'failed'. Only write when this drain still OWNS the row; see the
        // None arm on settle_failed_attempt.
        // The clock counts from the first session (spec section 15). Read it
        // from the database, not from the in-memory row: a user Retry after
        // the due query cleared it. An attempt that failed before it got the
        // session (a refused dial) starts the clock here.
        let now = crate::manifest::now_ms() as i64 / 1000;
        let first_dial_at = db.start_outbox_clock(&row.id, now).unwrap_or(None);
        // A retry runs every 2 s. A `paused` trace line is rate-limited like
        // the log. The give-up line is always written.
        let log = retry_log_due(row.attempts) || delivery_expired(now, first_dial_at);
        let obs = log.then_some(ctx.observability.as_ref());
        if let Ok(Some(state)) = settle_failed_attempt(db, &row.id, now, jitter, first_dial_at, obs)
        {
            // 3.3: a cancel or a revoke that lands during this drain already
            // wrote 'canceled'. Do not relabel it 'failed' or 'paused'.
            let wrote = db
                .set_transfer_state_unless_canceled(&row.id, state)
                .unwrap_or(false);
            // The last attempt is an end. A retry (paused) is not, so only the
            // end sends an event.
            if wrote && state == "failed" {
                let _ = ctx.tx.send(EngineEvent::TransferFailed {
                    transfer_id: row.id,
                    error: DELIVERY_LIMIT_ERROR.into(),
                });
            }
        }
    };

    // Settle terminally, and only if this drain still OWNS the row. Used by
    // the two permanent-failure paths below.
    let terminal = |db: &Db, why: String| {
        if db
            .mark_outbox_terminal_failed(&row.id, &why)
            .unwrap_or(false)
        {
            ctx.observability.record(TraceLine {
                at_ms: crate::manifest::now_ms(),
                level: "WARN".into(),
                target: "outbox".into(),
                message: format!(
                    "drain failed permanently for {}: {why}",
                    hex::encode(row.id)
                ),
            });
            // B2: the transfers row was written 'queued' at enqueue; leaving it
            // there forever is the one state the UI cannot explain. The outbox
            // write is the authority, so this is gated on it.
            // 3.3: a cancel or a revoke during this drain must keep 'canceled'.
            if db
                .set_transfer_state_unless_canceled(&row.id, "failed")
                .unwrap_or(false)
            {
                // The sender must say that it ended. The thread refetches on
                // this event, and the Android foreground service stops on it.
                let _ = ctx.tx.send(EngineEvent::TransferFailed {
                    transfer_id: row.id,
                    error: why,
                });
            }
        }
    };

    let manifest = match Manifest::from_cbor(&row.manifest) {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!("outbox drain: row {} undecodable: {e}", short_id(&row.id));
            // An undecodable manifest is permanent: retrying re-reads the same
            // bytes forever. Terminal instead of burning the attempt budget.
            terminal(db, format!("undecodable manifest: {e}"));
            return;
        }
    };
    // `paths` is indexed by item index (sender.rs looks it up with
    // `item.index as usize`), not by position among the items.
    let mut paths: Vec<Option<PathBuf>> = vec![None; manifest.items.len()];
    for item in &manifest.items {
        if item.is_binary() {
            let path = ctx
                .staging
                .find_staged(&row.payload_id, item.index, item.name.as_deref());
            // B3: a staged file that is NOT THERE will still not be there on
            // the next attempt, so retrying burns the whole 30 minute limit
            // to arrive at the same failure. The reachable
            // way to get here is cancel (which removes staging) followed by
            // retry, which re-arms the row -- the SEMANTICS of that pair are
            // parked for the user, but the harm (a silent burn of 30
            // minutes) is not. Terminal on
            // the first attempt, exactly like an undecodable manifest above.
            if !path.exists() {
                // An old staged path ends in the user file name, so neither
                // the log nor the reason names the path.
                tracing::warn!(
                    "outbox drain: row {} staged file for item {} is gone",
                    short_id(&row.id),
                    item.index
                );
                terminal(
                    db,
                    format!("staged file for item {} is missing", item.index),
                );
                return;
            }
            paths[item.index as usize] = Some(path);
        }
    }
    // R-D: an unknown peer is a failure, not a panic -- the connect closure
    // returns "not discovered" and the row goes back to pending with backoff.
    match send_secure_with(
        &ctx.sessions,
        row.peer_device_id,
        &manifest,
        &paths,
        &ctx.tx,
        db,
        resume_wait_for(&ctx.peer_versions, &row.peer_device_id),
    )
    .await
    {
        // R-C: send_transfer already read the peer's Ack and returns Ok ONLY on
        // complete && hash_ok (Err on mismatch/close), so Ok(()) IS the ack.
        Ok(_) => {
            // B2: gate the transfers write on the outbox transition actually
            // having matched a row. A drain whose row was canceled mid-send
            // matches nothing here, and reporting that share as 'done' to the
            // UI is the worst possible direction for the wrong state.
            if db.mark_outbox_awaiting_ack(&row.id).unwrap_or(false)
                && db.mark_outbox_done(&row.id).unwrap_or(false)
            {
                // Record AFTER the gate. A row canceled mid-send matches
                // nothing here, so it must not log a delivery it never made.
                ctx.observability.record(TraceLine {
                    at_ms: crate::manifest::now_ms(),
                    level: "INFO".into(),
                    target: "outbox".into(),
                    message: format!("drain delivered {}", hex::encode(row.id)),
                });
                // The peer has the data and the row is done. A done row never
                // sends again, so the staged copy is not needed. Without this
                // step, delivered sends fill the disk until the next start.
                // A failed cleanup must not change the result of the send.
                if let Err(e) = ctx.staging.cleanup(&row.payload_id) {
                    tracing::warn!(
                        "staging cleanup after a delivered send failed: {}",
                        log_err(&e)
                    );
                }
                // F4: the transfers row enqueue wrote has to follow the row to
                // its end, or a delivered share stays "queued" in the UI
                // forever. Same best-effort treatment as the settles beside it:
                // a missing row must not turn a successful send into a failed
                // drain.
                // 3.3: a cancel during this drain keeps 'canceled'.
                if db
                    .set_transfer_state_unless_canceled(&row.id, "done")
                    .unwrap_or(false)
                {
                    // The sender must say that it finished. Without this the
                    // thread kept its old bubble until an unrelated event, and
                    // the Android foreground service (started by the first
                    // transfer.progress) never stopped.
                    let _ = ctx.tx.send(EngineEvent::TransferDone {
                        transfer_id: row.id,
                    });
                }
                // The batch gap: the next due row starts now, not at the next
                // poll. A failed row does not wake the worker.
                if let Some(worker) = ctx.wake.upgrade() {
                    let _ = worker.try_send(DrainTrigger::Timer);
                }
            }
        }
        Err(e) => {
            // B4: the receiver QUARANTINED an item. That is a verdict about
            // these exact bytes, not a transport hiccup, so it must not enter
            // the retry path: retrying re-sends the same payload, the receiver
            // recomputes the same hash, and the sender burns the whole 30 minute
            // limit before a row that cannot succeed
            // reads 'failed'. Record what the receiver said, settle once, stop.
            //
            // Only the item the ack NAMES is marked. The receiver reports the
            // FIRST failed item and AckMsg has room for exactly one, so the
            // sender does NOT know whether a manifest with several bad items
            // quarantined one or five. Marking them all would be a guess, and a
            // guess that writes 'quarantined' onto files the receiver actually
            // accepted is worse than silence. The honest one-item record
            // leaves the other items with NO ROW AT ALL, which is accurate:
            // this sender cannot see their outcome, and the receiver's own DB
            // is authoritative about them anyway.
            if let CoreError::Quarantined { item_index, .. } = e {
                // 'quarantined' is transfer_items vocabulary (spec 4.2), the
                // SAME word the receiver writes, so both sides agree on what a
                // held file is.
                //
                // The row is written HERE, from the manifest already in hand,
                // rather than with a bare set_item_state: nothing on the
                // outbound path creates sender-side transfer_items rows, so an
                // UPDATE would match zero rows and the verdict would evaporate.
                // A local DB write must not fail a drain, hence the `let _`.
                //
                // Two things the next reader will otherwise assume away:
                //  - NOTHING reads this row yet. There is no listItems in the
                //    UDL, no items variant in IpcRequest (only ListTransfers
                //    and ListInbox) and no item accessor in packages/core, so
                //    the row is DB-only today. Surfacing it is a Phase 4
                //    listItems job.
                //  - The verdict's REASON is persisted nowhere the user can
                //    see it: the outbox table has no error column and
                //    set_transfer_state writes only state + updated_at, so
                //    `why` below is consumed by tracing::warn! alone. The
                //    user-visible effect of this whole branch is therefore
                //    that a quarantined share fails IMMEDIATELY instead of
                //    after 30 minutes of retries -- the wording, not the
                //    timing, is what Phase 4 has to add.
                match manifest.items.iter().find(|i| i.index == item_index) {
                    Some(item) => {
                        let _ = db.upsert_item(&crate::store::transfers::ItemRow {
                            transfer_id: row.id,
                            item_index: item.index,
                            item_type: item.item_type.as_str().to_string(),
                            name: item.name.clone(),
                            mime: item.mime.clone(),
                            size: item.size,
                            hash: item.hash,
                            // Sender side: there is no local file at a
                            // destination, and inventing one would be a lie.
                            dest_path: None,
                            state: "quarantined".into(),
                        });
                    }
                    // The ack names an index this manifest does not have, so
                    // there is no item to name and guessing one would be worse
                    // than recording nothing. The verdict itself still settles
                    // the outbox row, but see below: the REASON survives only
                    // in this log line and on the item row.
                    None => tracing::warn!(
                        "outbox drain: peer quarantined item {item_index}, which is not in the manifest"
                    ),
                }
                tracing::warn!(
                    "outbox drain: peer quarantined item {} of transfer {}",
                    item_index,
                    short_id(&row.id),
                );
                terminal(
                    db,
                    format!("receiver quarantined item {item_index} after a hash mismatch"),
                );
                return;
            }
            // At most one line for each 30 s of one row. The line holds a
            // short peer id and the error kind, not an address or a file name.
            // The last attempt always logs.
            let now = crate::manifest::now_ms() as i64 / 1000;
            let first_dial_at = db
                .get_outbox(&row.id)
                .ok()
                .flatten()
                .and_then(|r| r.first_dial_at);
            if retry_log_due(row.attempts) || delivery_expired(now, first_dial_at) {
                tracing::warn!(
                    "outbox drain: send to {} failed (attempt {}): {}",
                    short_id(&row.peer_device_id),
                    row.attempts + 1,
                    log_err(&e)
                );
            }
            retry(rand::random::<u64>());
        }
    }
}

async fn read_identity_public(
    conn: &mut Connection<tokio::net::TcpStream>,
) -> Result<IdentityPublic> {
    match conn.recv().await? {
        Some(f) if f.kind == RecordType::Control => IdentityPublic::from_cbor(&f.body),
        Some(_) => Err(CoreError::Protocol(
            "expected identity public, got non-control frame".into(),
        )),
        None => Err(CoreError::Protocol("closed before identity public".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Task 3 fix round 2: a user Retry is a fresh send, not a resume. The
    // send floor reads the stored bytes_done, so Retry must reset it to 0.
    // Without the reset, a failed hash row stays at 100 percent while the
    // data goes again.
    #[test]
    fn a_user_retry_resets_bytes_done_to_zero() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();
        let manifest = Manifest::batch(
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
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[f]).unwrap();
        let total = db.get_transfer(&id).unwrap().unwrap().bytes_total;
        assert!(total > 0);
        // The drain sent every byte, then the receiver reported a bad hash.
        assert!(db.mark_outbox_sending(&id).unwrap());
        db.set_bytes_done(&id, total).unwrap();
        assert!(db.mark_outbox_terminal_failed(&id, "hash").unwrap());
        db.set_transfer_state(&id, "failed").unwrap();

        assert_eq!(retry_with(&db, id).unwrap(), Some([3u8; 16]));

        let row = db.get_transfer(&id).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert_eq!(row.bytes_done, 0, "a retry starts the bar again at 0");
    }

    // The folder roots are extra data. A failure to read them must not stop
    // the inbox row from being stored.
    #[test]
    fn record_inbox_stores_the_row_when_group_roots_fails() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        // With no transfer_items table, group_roots returns an error.
        db.conn()
            .execute_batch("DROP TABLE transfer_items")
            .unwrap();
        let m = Manifest::new(
            PayloadKind::Media,
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "x".into(),
            },
            vec![],
        );
        let (row, first) = Engine::record_inbox(&db, &m, &["/a".to_string()]).unwrap();
        assert!(first);
        assert!(row.group_roots.is_empty());
        assert_eq!(db.list_inbox().unwrap().len(), 1);
    }

    // P4 Task 12. The clock is a parameter, so these cases never sleep.
    #[test]
    fn progress_gate_reports_inside_the_interval_only_on_the_last_chunk() {
        let t0 = std::time::Instant::now();
        let mut g = ProgressGate::new(0, 300, PROGRESS_INTERVAL, t0);
        assert_eq!(g.add(100, t0 + std::time::Duration::from_millis(10)), None);
        assert_eq!(g.add(100, t0 + std::time::Duration::from_millis(20)), None);
        assert_eq!(
            g.add(100, t0 + std::time::Duration::from_millis(30)),
            Some((300, 300)),
            "the chunk that reaches the total always reports"
        );
    }

    #[test]
    fn progress_gate_reports_after_the_interval_with_the_summed_done() {
        let t0 = std::time::Instant::now();
        let mut g = ProgressGate::new(0, 10_000, PROGRESS_INTERVAL, t0);
        assert_eq!(g.add(100, t0 + std::time::Duration::from_millis(10)), None);
        assert_eq!(
            g.add(150, t0 + std::time::Duration::from_millis(120)),
            Some((250, 10_000)),
            "one event, with both chunks summed"
        );
    }

    #[test]
    fn progress_gate_never_reports_a_zero_total() {
        let t0 = std::time::Instant::now();
        let mut g = ProgressGate::new(0, 0, PROGRESS_INTERVAL, t0);
        assert_eq!(g.add(0, t0 + std::time::Duration::from_millis(500)), None);
    }

    // 3.2: a resume that skips chunks starts from the bytes the receiver
    // already holds, so the bar reaches 100%.
    #[test]
    fn progress_gate_seeds_a_resume_with_the_bytes_already_held() {
        let t0 = std::time::Instant::now();
        // 300 of 1000 bytes already on disk, then the last new chunk.
        let mut g = ProgressGate::new(300, 1000, PROGRESS_INTERVAL, t0);
        assert_eq!(
            g.add(700, t0 + std::time::Duration::from_millis(10)),
            Some((1000, 1000)),
            "the seed plus the new bytes reaches the total"
        );
    }

    // 3.2: `done` never passes the total, even when the seed is large.
    #[test]
    fn progress_gate_caps_done_at_the_total() {
        let t0 = std::time::Instant::now();
        let mut g = ProgressGate::new(900, 1000, PROGRESS_INTERVAL, t0);
        assert_eq!(
            g.add(500, t0 + std::time::Duration::from_millis(10)),
            Some((1000, 1000)),
            "done is capped at the total, never above it"
        );
    }

    fn test_device(id: [u8; 16]) -> DeviceInfo {
        DeviceInfo {
            device_id: id,
            name: "peer".into(),
            addr: "127.0.0.1:9".parse().unwrap(),
            paired: false,
        }
    }

    #[test]
    fn reserve_charges_three_attempts_then_closes() {
        let now = std::time::Instant::now();
        let mut slot = CodeSlot {
            armed: Some(ArmedCode {
                code: "123456".into(),
                attempts: 0,
                expires_at: now + CODE_TTL,
                generation: 1,
            }),
            end: None,
        };
        for _ in 0..CODE_MAX_TRIES {
            assert!(matches!(reserve(&mut slot, now), Reserve::Code { .. }));
        }
        assert!(matches!(reserve(&mut slot, now), Reserve::Exhausted));
        assert!(slot.armed.is_none());
        assert_eq!(slot.end, Some(CodeEnd::Exhausted));
    }

    #[test]
    fn reserve_reports_expired_past_the_deadline() {
        let now = std::time::Instant::now();
        let mut slot = CodeSlot {
            armed: Some(ArmedCode {
                code: "123456".into(),
                attempts: 0,
                expires_at: now,
                generation: 1,
            }),
            end: None,
        };
        assert!(matches!(reserve(&mut slot, now), Reserve::Expired));
        assert_eq!(slot.end, Some(CodeEnd::Expired));
    }

    #[test]
    fn settle_clears_only_on_the_last_try_and_only_for_the_current_generation() {
        let mut slot = CodeSlot {
            armed: Some(ArmedCode {
                code: "123456".into(),
                attempts: CODE_MAX_TRIES,
                expires_at: std::time::Instant::now() + CODE_TTL,
                generation: 4,
            }),
            end: None,
        };
        settle_after_try(&mut slot, 3); // stale generation: a re-arm happened
        assert!(
            slot.armed.is_some(),
            "a stale settle must not clear the new arm"
        );
        settle_after_try(&mut slot, 4);
        assert!(slot.armed.is_none());
        assert_eq!(slot.end, Some(CodeEnd::Exhausted));
    }

    // R5: arming one pairing mode clears the other. A code arm holds the code
    // slot. A QR arm or a cancel clears the code and records why.
    #[test]
    fn arming_one_pairing_mode_clears_the_other() {
        let mut slot = CodeSlot::default();

        // The code arm fills the slot and clears any earlier end reason.
        arm_code_slot(&mut slot, "123456".into(), CODE_TTL, 1);
        assert!(slot.armed.is_some(), "the code arm reads Armed");
        assert_eq!(slot.end, None, "the code arm clears the earlier end reason");

        // A QR arm clears the live code and records the cancel.
        clear_code_slot(&mut slot);
        assert!(slot.armed.is_none(), "the QR arm clears the code");
        assert_eq!(
            slot.end,
            Some(CodeEnd::Cancelled),
            "the QR arm records the cancel"
        );

        // The reverse: a code arm replaces a live QR arm and reads Armed again.
        arm_code_slot(&mut slot, "123456".into(), CODE_TTL, 2);
        assert!(slot.armed.is_some(), "the code arm replaces the QR arm");
        assert_eq!(slot.end, None, "the code arm clears the previous cancel");
    }

    #[test]
    fn format_code_keeps_leading_zeros() {
        assert_eq!(format_code(7341), "007341");
        assert_eq!(format_code(0), "000000");
        assert_eq!(format_code(999_999), "999999");
    }

    #[test]
    fn a_new_pairing_code_is_always_six_digits() {
        for _ in 0..200 {
            let c = new_pairing_code();
            assert_eq!(c.len(), 6);
            assert!(c.chars().all(|ch| ch.is_ascii_digit()));
        }
    }

    #[tokio::test]
    async fn lost_removes_the_row_and_sends_device_lost() {
        let id = [7u8; 16];
        let devices = Mutex::new(HashMap::from([(id, test_device(id))]));
        let (tx, mut rx) = broadcast::channel(8);
        handle_lost(&devices, &tx, [9u8; 16], id).await;
        assert!(devices.lock().await.get(&id).is_none());
        assert!(matches!(rx.try_recv(), Ok(EngineEvent::DeviceLost(got)) if got == id));
    }

    fn trusted_in(db: &Db, id: [u8; 16], addr: Option<&str>) {
        db.upsert_pairing(&Pairing {
            peer_device_id: id,
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [1u8; 32],
            static_dh_pub: [2u8; 32],
            label: Some("peer".into()),
        })
        .unwrap();
        if let Some(a) = addr {
            db.set_peer_addr(&id, a.parse().unwrap()).unwrap();
        }
    }

    // The send path needs an address. The live map is the first choice. The
    // stored address is the fallback, so a spurious mDNS "lost" event (which
    // removes the live entry) does not turn a paired peer into "not discovered".
    #[tokio::test]
    async fn the_live_address_wins_over_the_stored_one() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [4u8; 16];
        trusted_in(&db, id, Some("10.0.0.4:1111"));
        let mut live = test_device(id);
        live.addr = "10.0.0.4:2222".parse().unwrap();
        let devices = Mutex::new(HashMap::from([(id, live)]));
        let got = resolve_peer_addr(&devices, &db, &id).await.unwrap();
        assert_eq!(got, "10.0.0.4:2222".parse().unwrap());
    }

    #[tokio::test]
    async fn a_paired_peer_missing_from_the_live_map_uses_its_stored_address() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [5u8; 16];
        trusted_in(&db, id, Some("10.0.0.5:3333"));
        let devices = Mutex::new(HashMap::new());
        let got = resolve_peer_addr(&devices, &db, &id).await.unwrap();
        assert_eq!(got, "10.0.0.5:3333".parse().unwrap());
    }

    #[tokio::test]
    async fn a_peer_with_no_live_entry_and_no_stored_address_is_not_discovered() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [6u8; 16];
        trusted_in(&db, id, None);
        let devices = Mutex::new(HashMap::new());
        let err = resolve_peer_addr(&devices, &db, &id).await.unwrap_err();
        assert!(err.to_string().contains("not discovered"), "got {err}");
        // An unknown peer says the same.
        let err = resolve_peer_addr(&devices, &db, &[7u8; 16])
            .await
            .unwrap_err();
        assert!(err.to_string().contains("not discovered"), "got {err}");
    }

    // A found event for a TRUSTED peer saves the new address, because the peer
    // picks a new port on every launch. Without this the stored address stays
    // the one from the day of pairing.
    #[tokio::test]
    async fn a_found_event_for_a_trusted_peer_saves_its_new_address() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [8u8; 16];
        trusted_in(&db, id, Some("10.0.0.8:1000"));
        let devices = Mutex::new(HashMap::new());
        let seeded = Mutex::new(std::collections::HashSet::new());
        let mut info = test_device(id);
        info.paired = true;
        info.addr = "10.0.0.8:2000".parse().unwrap();
        assert!(
            note_found(&db, &devices, &seeded, &info).await,
            "first sighting is new"
        );
        assert_eq!(
            db.peer_addr(&id).unwrap(),
            Some("10.0.0.8:2000".parse().unwrap())
        );
        assert_eq!(devices.lock().await.get(&id).unwrap().addr, info.addr);
        // The same peer again, same address: not new.
        assert!(!note_found(&db, &devices, &seeded, &info).await);
    }

    #[tokio::test]
    async fn a_found_event_for_an_unpaired_device_saves_nothing() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [9u8; 16];
        let devices = Mutex::new(HashMap::new());
        let seeded = Mutex::new(std::collections::HashSet::new());
        let info = test_device(id); // paired: false
        assert!(note_found(&db, &devices, &seeded, &info).await);
        assert_eq!(db.peer_addr(&id).unwrap(), None);
    }

    // The OTHER device unpaired us. That peer has just connected to us, so it is
    // on the network. It stays in the live map as an unpaired nearby device,
    // and the UI is told the pairing is gone, not that the device is lost.
    #[tokio::test]
    async fn a_remote_unpair_keeps_the_peer_listed_as_unpaired() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [11u8; 16];
        trusted_in(&db, id, Some("127.0.0.1:9"));
        let mut info = test_device(id);
        info.paired = true;
        let devices: SharedDevices = Arc::new(Mutex::new(HashMap::from([(id, info)])));
        let (tx, mut rx) = broadcast::channel(8);

        Engine::revoke_remote(&db, &devices, &Arc::default(), &tx, id)
            .await
            .unwrap();

        assert_eq!(db.get_pairing(&id).unwrap().unwrap().state, "revoked");
        let kept = devices.lock().await.get(&id).cloned();
        assert!(
            kept.as_ref().is_some_and(|d| !d.paired),
            "the peer stays listed as unpaired, got {kept:?}"
        );
        let mut seen = Vec::new();
        while let Ok(e) = rx.try_recv() {
            seen.push(e);
        }
        assert!(seen
            .iter()
            .any(|e| matches!(e, EngineEvent::PairingRevoked(got) if *got == id)));
        assert!(
            !seen.iter().any(|e| matches!(e, EngineEvent::DeviceLost(_))),
            "the device is not lost, got {seen:?}"
        );
    }

    // A sighting on the network ends "only a saved address". A revoke keeps a
    // seen peer in the list as a nearby device, and drops a merely seeded one.
    #[tokio::test]
    async fn a_found_event_marks_a_seeded_peer_as_seen() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [10u8; 16];
        let devices = Mutex::new(HashMap::new());
        let seeded = Mutex::new(std::collections::HashSet::from([id]));
        note_found(&db, &devices, &seeded, &test_device(id)).await;
        assert!(!seeded.lock().await.contains(&id));
    }

    #[tokio::test]
    async fn lost_for_an_unknown_device_is_silent() {
        let devices = Mutex::new(HashMap::new());
        let (tx, mut rx) = broadcast::channel(8);
        handle_lost(&devices, &tx, [9u8; 16], [7u8; 16]).await;
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn lost_for_the_own_device_is_ignored() {
        let me = [9u8; 16];
        let devices = Mutex::new(HashMap::from([(me, test_device(me))]));
        let (tx, mut rx) = broadcast::channel(8);
        handle_lost(&devices, &tx, me, me).await;
        assert!(devices.lock().await.contains_key(&me));
        assert!(rx.try_recv().is_err());
    }

    /// D10/D11: the beacon must derive from the CURRENT profile fields.
    ///
    /// `Profile` cannot be built here: its `advertiser` field is a live mDNS
    /// `ServiceDaemon`, which binds sockets. So this drives the loop's helper
    /// with a stand-in source that has a RENAMED name and `Away`. A payload
    /// that stopped reading its source (a captured name, a hard-coded Online)
    /// would fail here.
    #[test]
    fn presence_payload_derives_from_the_profile_source() {
        struct FakeSource {
            session_id: [u8; 16],
            name: String,
            state: PresenceState,
        }
        impl PresenceSource for FakeSource {
            fn session_id(&self) -> [u8; 16] {
                self.session_id
            }

            fn resolved_name(&self) -> String {
                self.name.clone()
            }

            fn presence_state(&self) -> PresenceState {
                self.state
            }
        }
        let p = presence_payload_from(
            &FakeSource {
                session_id: [2u8; 16],
                name: "renamed".into(),
                state: PresenceState::Away,
            },
            [1u8; 16],
            7,
            1234,
        );
        assert_eq!(p.device_id, [1u8; 16]);
        assert_eq!(p.session_id, [2u8; 16]);
        assert_eq!(p.name, "renamed");
        assert_eq!(p.state, PresenceState::Away);
        assert_eq!(p.seq, 7);
        assert_eq!(p.sent_at_ms, 1234);
    }

    #[test]
    fn parse_json_string_array_inverts_json_string_array() {
        for case in [
            vec![],
            vec!["/tmp/a.bin".to_string()],
            vec![r#"C:\tmp\q"#.to_string(), r#"/a"b"#.to_string()],
            vec!["/tmp/\u{1}tab\t\nnl\r\u{8}\u{c}".to_string()],
            vec!["/tmp/caf\u{e9}/\u{1f4f7}.jpg".to_string()],
        ] {
            assert_eq!(parse_json_string_array(&json_string_array(&case)), case);
        }
    }

    /// B3: the saved_paths column is hand-built JSON that both bridges parse
    /// with serde_json. A path that needs escaping must still parse, and a
    /// control byte must not be passed through raw -- serde_json rejects a raw
    /// control in a string, and the row would bridge as `null` (the corrupt-row
    /// signal) instead of a real list. daak-core cannot assert this with
    /// serde_json (it has no such dependency), so these are the exact strings
    /// serde_json's own escaping produces, pinned here and on the bridge side.
    #[test]
    fn saved_paths_json_escapes_what_a_path_can_contain() {
        assert_eq!(json_string_array(&[]), "[]");
        assert_eq!(
            json_string_array(&["/tmp/a.bin".into()]),
            r#"["/tmp/a.bin"]"#
        );
        assert_eq!(
            json_string_array(&["/tmp/a".into(), "/tmp/b".into()]),
            r#"["/tmp/a","/tmp/b"]"#
        );
        assert_eq!(
            json_string_array(&[r#"C:\tmp\q"#.into(), r#"/a"b"#.into()]),
            r#"["C:\\tmp\\q","/a\"b"]"#
        );
        assert_eq!(
            json_string_array(&["/tmp/\u{1}tab\t\nnl\r\u{8}\u{c}".into()]),
            r#"["/tmp/\u0001tab\t\nnl\r\b\f"]"#
        );
    }

    /// Finding 3. Both device-id guards are pinned here, as UNIT tests on the
    /// guard itself, because neither can be reached through the public API:
    ///
    /// * the Expected-arm case -- a mismatched dialer ALSO builds its Noise
    ///   prologue from the wrong bundle, so the handshake fails first and for a
    ///   different reason, with the guard never reached. The pre-existing
    ///   integration test `a_bundle_matched_arm_still_refuses_an_inbound_from_a
    ///   _different_device` passes on that earlier failure, which is exactly
    ///   why a mutation of the guard left all seven tests green;
    /// * the Open-arm case -- reaching it needs a Hello that names one device
    ///   and an in-band identity that names another, and no Engine-initiated
    ///   dial produces that (the joiner derives both from the same Identity).
    ///
    /// What these prove: the guard REJECTS a mismatch with its own specific
    /// error, and ACCEPTS a match. They do not prove the guard is wired into
    /// the accept path -- the call sites above are the wiring, and the two are
    /// one-liners with no branch of their own.
    #[test]
    fn the_expected_arm_rejects_a_hello_naming_a_different_device() {
        let arm = [1u8; 16];
        assert!(expect_hello_matches_arm(arm, arm).is_ok());
        let err = expect_hello_matches_arm(arm, [2u8; 16]).unwrap_err();
        assert!(
            err.to_string().contains("pairing hello device mismatch"),
            "a specific rejection, not a generic one: {err}"
        );
    }

    #[test]
    fn the_open_arm_rejects_a_hello_disagreeing_with_the_in_band_identity() {
        let id = [3u8; 16];
        assert!(expect_open_hello_matches_identity(id, id).is_ok());
        let err = expect_open_hello_matches_identity(id, [4u8; 16]).unwrap_err();
        assert!(
            err.to_string().contains("open-arm hello device mismatch"),
            "a specific rejection, not a generic one: {err}"
        );
    }

    #[test]
    fn accept_error_classifies_protocol_rejection_as_non_fatal() {
        assert!(!accept_error_is_fatal(&crate::error::CoreError::Protocol(
            "x".into()
        )));
        assert!(accept_error_is_fatal(&crate::error::CoreError::Io(
            std::io::Error::other("boom")
        )));
    }

    /// R73: a QR pairing carries the peer's display name in its bundle, and
    /// the in-RAM device map must show that name at once. The vacant entry was
    /// seeded with the hex device id, so a peer whose discovery never resolves
    /// stayed a UUID on screen until a restart read the name back from the
    /// devices row.
    #[test]
    fn clean_peer_name_strips_controls_trims_and_caps() {
        assert_eq!(
            clean_peer_name("  Pixel\u{7} 8\n".into()).as_deref(),
            Some("Pixel 8")
        );
        assert_eq!(clean_peer_name("\u{0}\u{1}  ".into()), None);
        assert_eq!(
            clean_peer_name("x".repeat(200)).unwrap().chars().count(),
            64
        );
    }

    // The code-path label: a real announced name replaces the hex fallback,
    // and an absent or empty name keeps whatever label was there.
    #[test]
    fn announced_name_replaces_the_fallback_only_when_it_is_usable() {
        let addr = "127.0.0.1:9".parse().unwrap();
        let mut pairing = Pairing {
            peer_device_id: [3u8; 16],
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [1u8; 32],
            static_dh_pub: [2u8; 32],
            label: Some("a1b2c3d4e5f6a7b8".into()),
        };
        apply_announced_name(&mut pairing, None);
        assert_eq!(pairing.label.as_deref(), Some("a1b2c3d4e5f6a7b8"));
        apply_announced_name(
            &mut pairing,
            Some(ListenAddr {
                addr: Some(addr),
                name: Some("   ".into()),
            }),
        );
        assert_eq!(pairing.label.as_deref(), Some("a1b2c3d4e5f6a7b8"));
        apply_announced_name(
            &mut pairing,
            Some(ListenAddr {
                addr: Some(addr),
                name: Some(" Host Mac ".into()),
            }),
        );
        assert_eq!(pairing.label.as_deref(), Some("Host Mac"));
    }

    // A host with no LAN interface cannot resolve a dialable address. The name
    // frame must still carry the display name, or the joiner keeps the hex id
    // and this task's defect comes back. host_lan_addr reads the real interface
    // list and cannot be forced to fail here, so this pins the frame builder and
    // its CBOR round trip instead.
    #[test]
    fn the_name_frame_carries_the_name_without_an_address() {
        let frame = listen_addr_frame(None, "Host Mac");
        assert!(
            frame.addr.is_none(),
            "an absent address must not drop the frame"
        );
        let bytes = frame.to_cbor().unwrap();
        let back = ListenAddr::from_cbor(&bytes).unwrap();
        assert_eq!(back.name.as_deref(), Some("Host Mac"));
        assert!(back.addr.is_none());

        // The address still wins when it is present, so the QR path is unchanged.
        let addr: SocketAddr = "192.168.1.5:4000".parse().unwrap();
        let frame = listen_addr_frame(Some(addr), "Host Mac");
        assert_eq!(
            ListenAddr::from_cbor(&frame.to_cbor().unwrap())
                .unwrap()
                .addr,
            Some(addr)
        );
    }

    // An undelivered unpair notice is stale once the user pairs the device again.
    // Sending it later would unpair the new pairing.
    #[tokio::test]
    async fn a_new_pairing_clears_a_stale_unpair_notice() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let (tx, _rx) = broadcast::channel(8);
        let peer = [7u8; 16];
        db.add_unpair_notice(&peer).unwrap();
        assert!(db.has_unpair_notice(&peer));

        let pairing = Pairing {
            peer_device_id: peer,
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [1u8; 32],
            static_dh_pub: [2u8; 32],
            label: Some("peer".into()),
        };
        Engine::commit_pairing(&db, &pairing, &tx, None, false)
            .await
            .unwrap();
        assert!(!db.has_unpair_notice(&peer));
    }

    // A new pairing is a new relationship. The saved plans of an older pairing
    // of the same peer must not carry over.
    #[tokio::test]
    async fn a_new_pairing_removes_the_old_send_plans_of_that_peer() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let (tx, _rx) = broadcast::channel(8);
        let (peer, other) = ([7u8; 16], [8u8; 16]);
        let share = "ab".repeat(16);
        db.set_setting(&send_plan_key(&peer, &share).unwrap(), b"old")
            .unwrap();
        db.set_setting(&send_plan_key(&other, &share).unwrap(), b"keep")
            .unwrap();

        let pairing = Pairing {
            peer_device_id: peer,
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [1u8; 32],
            static_dh_pub: [2u8; 32],
            label: Some("peer".into()),
        };
        Engine::commit_pairing(&db, &pairing, &tx, None, false)
            .await
            .unwrap();
        assert!(db
            .list_settings_with_prefix(&send_plan_prefix(&peer))
            .unwrap()
            .is_empty());
        assert_eq!(
            db.list_settings_with_prefix(&send_plan_prefix(&other))
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn commit_pairing_seeds_the_bundle_name_not_the_hex_id() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id: [u8; 16] = hex::decode("00112233445566778899aabbccddeeff")
            .unwrap()
            .try_into()
            .unwrap();
        let pairing = Pairing {
            peer_device_id: id,
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [0u8; 32],
            static_dh_pub: [0u8; 32],
            label: Some("Halley's Mac".into()),
        };
        let devices: SharedDevices = Arc::new(Mutex::new(HashMap::new()));
        let (tx, _rx) = broadcast::channel(8);
        let addr: SocketAddr = "192.168.0.5:40000".parse().unwrap();
        Engine::commit_pairing(&db, &pairing, &tx, Some((&devices, addr)), false)
            .await
            .unwrap();
        let entry = devices
            .lock()
            .await
            .get(&id)
            .cloned()
            .expect("the pairing must seed the device map");
        assert_eq!(
            entry.name, "Halley's Mac",
            "the bundle name must win over the hex id"
        );
        assert!(entry.paired);
    }

    /// The fallback stays: a code pairing learns no name, so its empty label
    /// must still render as the hex device id rather than a blank row.
    #[tokio::test]
    async fn commit_pairing_falls_back_to_the_hex_id_for_an_empty_label() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let id = [7u8; 16];
        let pairing = Pairing {
            peer_device_id: id,
            state: "trusted".into(),
            paired_at: 0,
            verify_key: [0u8; 32],
            static_dh_pub: [0u8; 32],
            label: None,
        };
        let devices: SharedDevices = Arc::new(Mutex::new(HashMap::new()));
        let (tx, _rx) = broadcast::channel(8);
        let addr: SocketAddr = "192.168.0.5:40001".parse().unwrap();
        Engine::commit_pairing(&db, &pairing, &tx, Some((&devices, addr)), false)
            .await
            .unwrap();
        let entry = devices.lock().await.get(&id).cloned().unwrap();
        assert_eq!(entry.name, hex::encode(id));
    }

    // 3.3: the drain WON the pending->sending claim, then a cancel or a revoke
    // landed. The drain's transfers write is gated on the outbox transition,
    // which loses here -- but the row is already 'canceled', and a drain that
    // still wrote 'failed' would relabel a canceled share.
    #[test]
    fn a_cancel_during_a_drain_is_never_relabelled_failed() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let manifest = Manifest::text("revoke race");
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[]).unwrap();
        assert!(db.mark_outbox_sending(&id).unwrap());
        // The user cancels mid-drain. cancel's terminal write wins the outbox
        // guard, so the transfers row reads 'canceled'.
        cancel_with(&db, &staging, id).unwrap();
        // The drain still holds its own view and tries to settle terminally.
        assert!(!db
            .mark_outbox_terminal_failed(&id, "drain gave up")
            .unwrap());
        // The drain's guarded write must refuse, so the row stays canceled.
        assert!(!db
            .set_transfer_state_unless_canceled(&id, "failed")
            .unwrap());
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "canceled",
            "a cancel during a drain must not be relabelled failed"
        );
        // The same guard protects the delivered and the paused writes.
        assert!(!db.set_transfer_state_unless_canceled(&id, "done").unwrap());
        assert!(!db
            .set_transfer_state_unless_canceled(&id, "paused")
            .unwrap());
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
        // A row that is NOT canceled still accepts the write.
        let live = crate::outbox::enqueue(&db, &staging, &[4u8; 16], &Manifest::text("live"), &[])
            .unwrap();
        assert!(db
            .set_transfer_state_unless_canceled(&live, "failed")
            .unwrap());
        assert_eq!(db.get_transfer(&live).unwrap().unwrap().state, "failed");
    }

    // B2 (4): the FAILURE path was the one settle round 2 left ungated. A
    // canceled row is terminal and is never re-pended, so writing `paused`
    // there stranded a canceled share in a retrying state permanently -- the
    // same wrong-direction bug as the success path, one branch over.
    #[test]
    fn a_lost_backoff_guard_writes_no_transfer_state_at_all() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let manifest = Manifest::text("race");
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[]).unwrap();

        // Cancel owns the row; the drain's backoff guard matches nothing.
        cancel_with(&db, &staging, id).unwrap();
        assert_eq!(
            settle_failed_attempt(&db, &id, 10_000, 0, Some(10_000), None).unwrap(),
            None,
            "a lost guard must yield no state to write"
        );
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "canceled",
            "a canceled share must not read as retrying"
        );
        // The winning case still reports the state. Different text, because
        // the outbox primary key IS the payload id and Manifest::text derives
        // it from the content.
        let other =
            crate::outbox::enqueue(&db, &staging, &[4u8; 16], &Manifest::text("other"), &[])
                .unwrap();
        assert!(db.mark_outbox_sending(&other).unwrap());
        assert_eq!(
            settle_failed_attempt(&db, &other, 10_000, 0, Some(10_000), None).unwrap(),
            Some("paused")
        );
    }

    // B2 (1): the drain settles a row whose outbox transition lost every
    // guard, and the transfers write was unconditional -- so a share the user
    // canceled mid-send was reported to the UI as DELIVERED. The outbox
    // transition is the authority; the transfers row only follows it.
    #[test]
    fn a_row_canceled_mid_sending_is_never_relabelled_done() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let manifest = Manifest::text("race");
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[]).unwrap();

        // The drain claimed the row, the user cancelled mid-flight, then the
        // drain's send completed and settled.
        assert!(db.mark_outbox_sending(&id).unwrap());
        cancel_with(&db, &staging, id).unwrap();
        assert!(
            !db.mark_outbox_awaiting_ack(&id).unwrap(),
            "guard must lose"
        );
        assert!(!db.mark_outbox_done(&id).unwrap(), "guard must lose");

        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "canceled",
            "a canceled share must stay canceled, not become done"
        );
    }

    // D3: the batch driver sends a failed batch again under a new id when the
    // engine retry fails. Its cancel of the old row must remove the staged
    // files. A failed row has no drain, so nothing reads them after the cancel.
    #[test]
    fn cancelling_a_failed_row_removes_its_staged_files() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();
        let manifest = Manifest::batch(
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
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[f]).unwrap();
        assert!(db.mark_outbox_sending(&id).unwrap());
        assert!(db.mark_outbox_terminal_failed(&id, "gave up").unwrap());
        db.set_transfer_state(&id, "failed").unwrap();
        assert!(staging.staged_path(&manifest.payload_id, 0).exists());

        cancel_with(&db, &staging, id).unwrap();

        assert!(!root.path().join(hex::encode(manifest.payload_id)).exists());
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
        // F5: the cancel claims the row. A later retry cannot re-arm a row
        // whose staged files are gone.
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(retry_with(&db, id).unwrap(), None);
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
        // A second cancel finds no row to claim. It changes nothing.
        cancel_with(&db, &staging, id).unwrap();
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
    }

    // Item B: a cancel of a `pending` row deleted the staged files but left
    // the outbox row `failed`. A later Retry then re-armed a row with no files.
    // The cancel now marks the row `canceled`, so no query and no retry
    // selects it again.
    #[test]
    fn cancelling_a_pending_row_marks_it_canceled_so_a_retry_cannot_rearm_it() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();
        let manifest = Manifest::batch(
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
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[f]).unwrap();
        assert!(staging.staged_path(&manifest.payload_id, 0).exists());

        cancel_with(&db, &staging, id).unwrap();

        assert!(!root.path().join(hex::encode(manifest.payload_id)).exists());
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(
            retry_with(&db, id).unwrap(),
            None,
            "no re-arm without files"
        );
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
        assert!(db.due_outbox(i64::MAX).unwrap().is_empty());
        assert_eq!(db.count_outbox_for_peer(&[3u8; 16]).unwrap(), 0);
        assert!(
            !db.live_outbox_payload_ids()
                .unwrap()
                .contains(&manifest.payload_id),
            "the startup sweep may remove what is left of a canceled row"
        );
        // A second cancel finds nothing to claim. It changes nothing.
        cancel_with(&db, &staging, id).unwrap();
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
    }

    // Item B: a cancel during a drain claims the `sending` row as `canceled`.
    // Every settle of that drain loses its guard, so the drain ends as before.
    #[test]
    fn a_cancel_during_a_drain_leaves_the_row_canceled_for_every_settle() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let id =
            crate::outbox::enqueue(&db, &staging, &[3u8; 16], &Manifest::text("d"), &[]).unwrap();
        assert!(db.mark_outbox_sending(&id).unwrap());
        cancel_with(&db, &staging, id).unwrap();
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(
            settle_failed_attempt(&db, &id, 10_000, 0, Some(10_000), None).unwrap(),
            None
        );
        // The give-up path loses its guard too.
        assert_eq!(
            settle_failed_attempt(
                &db,
                &id,
                10_000 + DELIVERY_LIMIT_SECS,
                0,
                Some(10_000),
                None
            )
            .unwrap(),
            None
        );
        assert!(!db.mark_outbox_awaiting_ack(&id).unwrap());
        assert!(!db.mark_outbox_done(&id).unwrap());
        assert_eq!(db.reset_inflight_outbox().unwrap(), 0);
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "canceled");
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "canceled");
    }

    // B2 (2): cancelling an already-DELIVERED row must not relabel it. The
    // outbox UPDATE is guarded on state IN ('pending','sending') and loses, so
    // the transfers write must not happen either.
    #[test]
    fn cancelling_a_delivered_row_leaves_it_done() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Staging::new(root.path().to_path_buf());
        let manifest = Manifest::text("delivered");
        let id = crate::outbox::enqueue(&db, &staging, &[3u8; 16], &manifest, &[]).unwrap();
        db.mark_outbox_sending(&id).unwrap();
        db.mark_outbox_awaiting_ack(&id).unwrap();
        db.mark_outbox_done(&id).unwrap();
        db.set_transfer_state(&id, "done").unwrap();

        cancel_with(&db, &staging, id).unwrap();
        assert_eq!(
            db.get_outbox(&id).unwrap().unwrap().state,
            "done",
            "the outbox row stays delivered"
        );
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "done",
            "an already-delivered share must not read as cancelled"
        );
    }

    // B2 (3): a transient failure is NOT terminal. 'paused' is spec 4.2's
    // honest state for a row in retry backoff; 'failed' is the give-up. The
    // old code wrote 'failed' on the FIRST failed attempt, which made a row
    // about to be retried indistinguishable from one that gave up.
    #[test]
    fn a_backed_off_attempt_reads_paused_and_the_give_up_reads_failed() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&OutboxRow {
            id: [1u8; 16],
            payload_id: [2u8; 16],
            peer_device_id: [3u8; 16],
            manifest: vec![],
            total_bytes: 0,
            attempts: 0,
            next_attempt_at: 0,
            state: "pending".into(),
            created_at: 0,
            updated_at: 0,
            first_dial_at: None,
        })
        .unwrap();

        // The backoff guard is `sending -> pending`, so a row that is still
        // `pending` never matched it: this assertion passed VACUOUSLY before
        // settle_failed_attempt started reporting the lost guard.
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], 1_000, 0, Some(0), None).unwrap(),
            Some("paused")
        );
        // A SECOND row for the give-up: the first row is no longer `sending`
        // (the backoff just moved it), so its guard would lose and the answer
        // would be None for the wrong reason.
        db.enqueue_outbox(&OutboxRow {
            id: [9u8; 16],
            payload_id: [8u8; 16],
            peer_device_id: [3u8; 16],
            manifest: vec![],
            total_bytes: 0,
            attempts: 0,
            next_attempt_at: 0,
            state: "sending".into(),
            created_at: 0,
            updated_at: 0,
            first_dial_at: None,
        })
        .unwrap();
        assert_eq!(
            settle_failed_attempt(&db, &[9u8; 16], DELIVERY_LIMIT_SECS, 0, Some(0), None).unwrap(),
            Some("failed"),
            "the give-up is the only terminal failure"
        );
    }

    // B3: a row whose staged bytes are gone must not burn the whole 30 minute
    // limit. A staged path that is absent is permanent
    // (exactly like an undecodable manifest), so it settles terminally on the
    // FIRST attempt. A cancel is final now, so this test removes the files by hand.
    #[tokio::test]
    async fn a_rearmed_row_with_no_staged_file_settles_on_the_first_attempt() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();
        let item =
            crate::manifest::Item::from_file(0, &f, crate::manifest::CHUNK_SIZE_DEFAULT).unwrap();
        let manifest = Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![item],
        )
        .unwrap();
        let id = crate::outbox::enqueue(
            &db,
            &staging,
            &[9u8; 16],
            &manifest,
            std::slice::from_ref(&f),
        )
        .unwrap();

        // A cancel is final now, so a row cannot lose its files that way.
        // Remove the staged files by hand: any other cleanup gives the same state.
        staging.cleanup(&manifest.payload_id).unwrap();
        assert!(db.mark_outbox_sending(&id).unwrap());

        let row = db.get_outbox(&id).unwrap().unwrap();
        // An empty registry means the send leg cannot be reached, which is the
        // point: the missing-file check fires FIRST.
        let sessions: SharedSessions = Arc::new(Mutex::new(SessionRegistry::new(
            std::time::Duration::from_secs(1),
            Box::new(|_| -> BoxFutureConn {
                Box::pin(async { unreachable!("a missing staged file must not dial") })
            }) as BoxConnect,
        )));
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx: broadcast::channel(8).0,
                sessions,
                wake: mpsc::channel(1).0.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;

        let after = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(after.state, "failed", "settled terminally");
        assert_eq!(
            after.attempts, 0,
            "a permanent failure must not burn the retry budget"
        );
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "failed",
            "the transfers row follows the terminal settle (B2)"
        );
        assert!(
            db.due_outbox(i64::MAX).unwrap().is_empty(),
            "and it is not due again"
        );
    }

    // Task 5 privacy: an old staged path ends in the user file name. When the
    // staged file is gone, neither the log nor the `TransferFailed` error may
    // hold that name or that path.
    #[tokio::test]
    async fn a_missing_staged_file_is_reported_without_its_name_or_path() {
        const NAME: &str = "secret-trip-photo.bin";
        let log = crate::diag::RecentLog::with_capacity(64, None);
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(log.clone())
            .finish();
        // A thread default, not the global one. The drain runs on this thread,
        // because the test awaits it directly.
        let _guard = tracing::subscriber::set_default(subscriber);

        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join(NAME);
        std::fs::write(&f, b"data").unwrap();
        let item =
            crate::manifest::Item::from_file(0, &f, crate::manifest::CHUNK_SIZE_DEFAULT).unwrap();
        let manifest = Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![item],
        )
        .unwrap();
        let id = crate::outbox::enqueue(
            &db,
            &staging,
            &[9u8; 16],
            &manifest,
            std::slice::from_ref(&f),
        )
        .unwrap();
        let row = db.get_outbox(&id).unwrap().unwrap();
        let staged = staging.staged_path(&row.payload_id, 0);
        std::fs::remove_file(&staged).unwrap();
        assert!(db.mark_outbox_sending(&id).unwrap());

        let sessions: SharedSessions = Arc::new(Mutex::new(SessionRegistry::new(
            std::time::Duration::from_secs(1),
            Box::new(|_| -> BoxFutureConn {
                Box::pin(async { unreachable!("a missing staged file must not dial") })
            }) as BoxConnect,
        )));
        let (tx, mut rx) = broadcast::channel(8);
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx,
                sessions,
                wake: mpsc::channel(1).0.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;

        let mut error = None;
        while let Ok(ev) = rx.try_recv() {
            if let EngineEvent::TransferFailed { error: e, .. } = ev {
                error = Some(e);
            }
        }
        let error = error.expect("the drain sends TransferFailed");
        let ring = log.snapshot().join("");
        assert!(!ring.is_empty(), "the drain logs the missing file");
        let root_text = root.path().display().to_string();
        for (what, text) in [("log", &ring), ("TransferFailed error", &error)] {
            assert!(!text.contains(NAME), "the {what} names the file: {text}");
            assert!(
                !text.contains(&root_text),
                "the {what} names the staged path: {text}"
            );
        }
    }

    // ---------------------------------------------------------------- B4 ---
    // A receiver-side QUARANTINE is a verdict, not a transport failure. The
    // old code returned the same Err for both, so the generic retry path
    // burned the whole retry limit and the sender's UI said "failed" for
    // a file the receiver deliberately held. Socket-free: a MemConn-backed
    // registry plus a stub peer answers the ack, like session.rs's own test.
    fn stub_peer_registry(
        hash_ok: bool,
        item_index: u32,
    ) -> (
        SharedSessions<crate::net::secure::MemConn>,
        Arc<std::sync::atomic::AtomicUsize>,
    ) {
        let connects = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = connects.clone();
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(move |_p: [u8; 16]| {
                    let c = c.clone();
                    Box::pin(async move {
                        c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let (mine, mut theirs) = crate::net::secure::SecureConnection::<
                            crate::net::secure::MemConn,
                        >::test_pair();
                        tokio::spawn(async move {
                            use crate::net::FrameTransport;
                            let mut expect: Option<(Vec<u8>, u64)> = None;
                            let mut chunks = 0usize;
                            loop {
                                match theirs.recv().await {
                                    Ok(Some(f)) if f.kind == RecordType::Manifest => {
                                        // Read the whole manifest, then EVERY
                                        // chunk, and only then hash and ack --
                                        // what a real receiver does. Acking
                                        // after one chunk and hanging up would
                                        // test a broken peer, not a verdict.
                                        if let Ok(m) = Manifest::from_cbor(&f.body) {
                                            let total: u64 = m
                                                .items
                                                .iter()
                                                .map(|i| i.chunk_count.unwrap_or(0))
                                                .sum();
                                            expect = Some((m.payload_id.to_vec(), total));
                                        }
                                    }
                                    Ok(Some(f)) if f.kind == RecordType::Chunk => chunks += 1,
                                    Ok(Some(_)) => {}
                                    Ok(None) | Err(_) => return,
                                }
                                let Some((pid, total)) = expect.as_ref() else {
                                    continue;
                                };
                                if chunks < *total as usize {
                                    continue;
                                }
                                let ack = crate::control::AckMsg {
                                    transfer_id: <[u8; 16]>::try_from(pid.as_slice()).unwrap(),
                                    item_index,
                                    complete: true,
                                    hash_ok,
                                };
                                let _ = theirs
                                    .send(
                                        crate::session::CONTROL_STREAM,
                                        RecordType::Ack,
                                        Bytes::from(ack.to_cbor().unwrap()),
                                    )
                                    .await;
                                return;
                            }
                        });
                        Ok(mine)
                    })
                        as crate::session::BoxFutureConn<crate::net::secure::MemConn>
                }) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));
        (sessions, connects)
    }

    /// One real file, staged and enqueued exactly as a production send is, and
    /// NOT ONE LINE MORE. There is deliberately no `upsert_item` here: the
    /// sender's own item row is the code under test (nothing on the outbound
    /// path writes one today), and hand-inserting it in the fixture would let a
    /// green suite hide that the production path records nothing.
    fn enqueued_file(db: &Db, staging: &Staging) -> [u8; 16] {
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("a.bin");
        std::fs::write(&f, b"data").unwrap();
        let item =
            crate::manifest::Item::from_file(0, &f, crate::manifest::CHUNK_SIZE_DEFAULT).unwrap();
        let manifest = Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![item],
        )
        .unwrap();
        crate::outbox::enqueue(db, staging, &[9u8; 16], &manifest, std::slice::from_ref(&f))
            .unwrap()
    }

    async fn drain_one(
        db: &Arc<Db>,
        staging: &Arc<Staging>,
        sessions: SharedSessions<crate::net::secure::MemConn>,
        id: [u8; 16],
    ) -> Vec<EngineEvent> {
        assert!(
            db.mark_outbox_sending(&id).unwrap(),
            "the drain claims its row"
        );
        let row = db.get_outbox(&id).unwrap().unwrap();
        let (tx, mut rx) = broadcast::channel(64);
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx,
                sessions,
                wake: mpsc::channel(1).0.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;
        // The drain has returned, so every event it sent is already queued.
        let mut seen = Vec::new();
        while let Ok(e) = rx.try_recv() {
            seen.push(e);
        }
        seen
    }

    type Received = Arc<std::sync::Mutex<HashMap<u32, Vec<u8>>>>;

    /// A stub peer that keeps the bytes of each item, then acks the transfer.
    fn capturing_peer_registry() -> (SharedSessions<crate::net::secure::MemConn>, Received) {
        let received: Received = Arc::default();
        let store = received.clone();
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(move |_p: [u8; 16]| {
                    let store = store.clone();
                    Box::pin(async move {
                        let (mine, mut theirs) = crate::net::secure::SecureConnection::<
                            crate::net::secure::MemConn,
                        >::test_pair();
                        tokio::spawn(async move {
                            use crate::net::FrameTransport;
                            let Ok(Some(f)) = theirs.recv().await else {
                                return;
                            };
                            let m = Manifest::from_cbor(&f.body).unwrap();
                            let total: u64 = m.items.iter().filter_map(|i| i.chunk_count).sum();
                            for _ in 0..total {
                                let Ok(Some(f)) = theirs.recv().await else {
                                    return;
                                };
                                let (index, _, data) =
                                    crate::transfer::sender::decode_chunk_body(&f.body).unwrap();
                                store
                                    .lock()
                                    .unwrap()
                                    .entry(index)
                                    .or_default()
                                    .extend_from_slice(&data);
                            }
                            let ack = crate::control::AckMsg {
                                transfer_id: m.payload_id,
                                item_index: 0,
                                complete: true,
                                hash_ok: true,
                            };
                            let _ = theirs
                                .send(
                                    crate::session::CONTROL_STREAM,
                                    RecordType::Ack,
                                    Bytes::from(ack.to_cbor().unwrap()),
                                )
                                .await;
                            let _ = theirs.recv().await;
                        });
                        Ok(mine)
                    })
                        as crate::session::BoxFutureConn<crate::net::secure::MemConn>
                }) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));
        (sessions, received)
    }

    fn two_item_manifest(first: &Path, second: &Path) -> Manifest {
        Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            vec![
                crate::manifest::Item::from_file(0, first, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
                crate::manifest::Item::from_file(1, second, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            ],
        )
        .unwrap()
    }

    /// F4: names are case sensitive. Two names that differ only by case
    /// collide on a case-insensitive file system. Staging must keep both
    /// files, and the drain must send the bytes of each item.
    /// On a case-sensitive file system this test also passes on the base
    /// commit, because the two names do not collide there.
    #[tokio::test]
    async fn staging_two_files_whose_names_differ_only_by_case_keeps_both_and_the_outbox_drain_sends_each_correct_bytes(
    ) {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let src = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(src.path().join("x")).unwrap();
        std::fs::create_dir_all(src.path().join("y")).unwrap();
        let lower = src.path().join("x/a.txt");
        let upper = src.path().join("y/A.txt");
        std::fs::write(&lower, b"lower case bytes").unwrap();
        std::fs::write(&upper, b"UPPER CASE BYTES").unwrap();
        let manifest = two_item_manifest(&lower, &upper);
        let id = crate::outbox::enqueue(
            &db,
            &staging,
            &[9u8; 16],
            &manifest,
            &[lower.clone(), upper.clone()],
        )
        .expect("staging keeps both files");

        let (sessions, received) = capturing_peer_registry();
        let events = drain_one(&db, &staging, sessions, id).await;
        assert!(
            events.iter().any(
                |e| matches!(e, EngineEvent::TransferDone { transfer_id } if *transfer_id == id)
            ),
            "the drain completes, got {events:?}"
        );
        let received = received.lock().unwrap();
        assert_eq!(received[&0], b"lower case bytes");
        assert_eq!(received[&1], b"UPPER CASE BYTES");
        assert_eq!(std::fs::read(&lower).unwrap(), b"lower case bytes");
        assert_eq!(std::fs::read(&upper).unwrap(), b"UPPER CASE BYTES");
    }

    /// Upgrade pin: an outbox row staged before `item_<index>` keeps its file
    /// under the item name. The drain must still find that file.
    #[tokio::test]
    async fn the_drain_finds_a_file_staged_under_the_old_name_based_path() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let src = tempfile::tempdir().unwrap();
        let first = src.path().join("one.bin");
        let second = src.path().join("two.bin");
        std::fs::write(&first, b"first item").unwrap();
        std::fs::write(&second, b"second item").unwrap();
        let manifest = two_item_manifest(&first, &second);
        // No files: the row exists, but nothing is staged.
        let id = crate::outbox::enqueue(&db, &staging, &[9u8; 16], &manifest, &[]).unwrap();
        // The layout of the old version: <root>/<hex payload id>/<item name>.
        let old_dir = root.path().join(hex::encode(manifest.payload_id));
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::copy(&first, old_dir.join("one.bin")).unwrap();
        std::fs::copy(&second, old_dir.join("two.bin")).unwrap();

        let (sessions, received) = capturing_peer_registry();
        let events = drain_one(&db, &staging, sessions, id).await;
        assert!(
            events.iter().any(
                |e| matches!(e, EngineEvent::TransferDone { transfer_id } if *transfer_id == id)
            ),
            "the drain completes, got {events:?}"
        );
        let received = received.lock().unwrap();
        assert_eq!(received[&0], b"first item");
        assert_eq!(received[&1], b"second item");
    }

    /// Task 2b: a drain to a peer that announced 101 waits for the resume
    /// message. The peer holds the whole file, so no chunk goes out, and the
    /// stored progress is the held bytes, not 0.
    #[tokio::test]
    async fn a_drain_to_a_101_peer_sends_only_what_the_receiver_lacks() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let chunks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = chunks.clone();
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(move |_p: [u8; 16]| {
                    let seen = seen.clone();
                    Box::pin(async move {
                        let (mine, mut theirs) = crate::net::secure::SecureConnection::<
                            crate::net::secure::MemConn,
                        >::test_pair();
                        tokio::spawn(async move {
                            use crate::net::FrameTransport;
                            let Ok(Some(f)) = theirs.recv().await else {
                                return;
                            };
                            let m = Manifest::from_cbor(&f.body).unwrap();
                            let resume = crate::control::ResumeMsg {
                                transfer_id: m.payload_id,
                                ranges: vec![vec![]],
                            };
                            let _ = theirs
                                .send(
                                    crate::session::CONTROL_STREAM,
                                    RecordType::Nack,
                                    Bytes::from(resume.to_cbor().unwrap()),
                                )
                                .await;
                            // A sender that ignores the resume message sends
                            // its chunk now. Count it before the ack.
                            let wait = std::time::Duration::from_millis(300);
                            if let Ok(Ok(Some(f))) = tokio::time::timeout(wait, theirs.recv()).await
                            {
                                if f.kind == RecordType::Chunk {
                                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                }
                            }
                            let ack = crate::control::AckMsg {
                                transfer_id: m.payload_id,
                                item_index: 0,
                                complete: true,
                                hash_ok: true,
                            };
                            let _ = theirs
                                .send(
                                    crate::session::CONTROL_STREAM,
                                    RecordType::Ack,
                                    Bytes::from(ack.to_cbor().unwrap()),
                                )
                                .await;
                            // Keep the peer end open until the sender is done.
                            let _ = theirs.recv().await;
                        });
                        Ok(mine)
                    })
                        as crate::session::BoxFutureConn<crate::net::secure::MemConn>
                }) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));
        assert!(db.mark_outbox_sending(&id).unwrap());
        let row = db.get_outbox(&id).unwrap().unwrap();
        let peer_versions: PeerVersions = Arc::default();
        peer_versions
            .lock()
            .unwrap()
            .insert(row.peer_device_id, crate::discovery::mdns::PROTO_VERSION);
        let (tx, mut rx) = broadcast::channel(64);
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx,
                sessions,
                wake: mpsc::channel(1).0.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions,
            },
            row,
        )
        .await;
        assert_eq!(
            chunks.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "the receiver holds the file, so no chunk goes out"
        );
        let mut progress = Vec::new();
        while let Ok(e) = rx.try_recv() {
            if let EngineEvent::TransferProgress { bytes_done, .. } = e {
                progress.push(bytes_done);
            }
        }
        assert_eq!(progress, vec![4], "the bar starts at the held bytes");
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().bytes_done, 4);
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "done");
    }

    /// The resume wait follows the announced version. No announce, no wait.
    #[test]
    fn the_resume_wait_follows_the_announced_version() {
        let versions: PeerVersions = Arc::default();
        assert_eq!(resume_wait_for(&versions, &[1u8; 16]), None);
        versions.lock().unwrap().insert([1u8; 16], 100);
        assert_eq!(resume_wait_for(&versions, &[1u8; 16]), None);
        versions.lock().unwrap().insert([1u8; 16], 101);
        assert_eq!(
            resume_wait_for(&versions, &[1u8; 16]),
            Some(crate::transfer::RESUME_WAIT)
        );
    }

    /// B4 core: a hash-mismatch ack must NOT go through the generic retry
    /// path. The row settles on the FIRST attempt, the named item reads
    /// "quarantined" -- the one word from spec 4.2's vocabulary that the
    /// receiver also writes, so both sides name a held file the same way.
    #[tokio::test]
    async fn a_hash_mismatch_ack_quarantines_the_item_instead_of_retrying() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);

        let (sessions, _connects) = stub_peer_registry(false, 0);
        let events = drain_one(&db, &staging, sessions, id).await;
        assert!(
            events.iter().any(|e| matches!(
                e,
                EngineEvent::TransferFailed { transfer_id, error }
                    if *transfer_id == id && error.contains("quarantined")
            )),
            "a terminal failure sends TransferFailed with the reason, got {events:?}"
        );

        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(
            row.state, "failed",
            "a quarantine is terminal: the receiver will never accept these bytes"
        );
        assert_eq!(
            row.attempts, 0,
            "a permanent verdict must not burn a retry attempt"
        );
        assert!(
            db.due_outbox(i64::MAX).unwrap().is_empty(),
            "and it must not be due again"
        );
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "failed",
            "the transfers row follows the terminal settle"
        );

        assert_eq!(
            db.get_item(&id, 0).unwrap().unwrap().state,
            "quarantined",
            "the sender records the receiver's verdict, in the shared vocabulary"
        );
    }

    /// The blind re-send is skipped for a quarantine: the bytes are identical
    /// on a second attempt, so the hash verdict is identical too. ONE dial.
    #[tokio::test]
    async fn a_quarantine_never_re_dials_or_re_sends_the_payload() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);

        let (sessions, connects) = stub_peer_registry(false, 0);
        drain_one(&db, &staging, sessions, id).await;
        assert_eq!(
            connects.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "a hash mismatch is permanent; re-sending the same bytes cannot help"
        );
    }

    /// B4 fail-closed: a clean ack still delivers exactly as before.
    #[tokio::test]
    async fn a_clean_ack_still_marks_the_row_done() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);

        let (sessions, connects) = stub_peer_registry(true, 0);
        let events = drain_one(&db, &staging, sessions, id).await;
        // The sender must say that it finished. The thread refetches on this
        // event, and the Android foreground service stops on it.
        assert!(
            events.iter().any(
                |e| matches!(e, EngineEvent::TransferDone { transfer_id } if *transfer_id == id)
            ),
            "a delivered share sends TransferDone, got {events:?}"
        );
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "done");
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "done",
            "the transfers row follows a delivered share (B2/F4)"
        );
        assert_eq!(connects.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// B4 fail-closed: a GENUINE transport failure must still retry, still
    /// back off, and still count the attempt. Quarantine must not have
    /// narrowed the retry path for real errors.
    #[tokio::test]
    async fn an_unreachable_peer_still_backs_off_and_retries() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);

        // A connect closure that cannot reach the peer: the transport failure
        // path, entirely distinct from a hash verdict.
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(
                    |_p: [u8; 16]| -> crate::session::BoxFutureConn<crate::net::secure::MemConn> {
                        Box::pin(async {
                            Err(CoreError::Io(std::io::Error::new(
                                std::io::ErrorKind::ConnectionRefused,
                                "peer gone",
                            )))
                        })
                    },
                ) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));

        let events = drain_one(&db, &staging, sessions, id).await;
        // A retry is not an end. Neither TransferDone nor TransferFailed may
        // go out, or the UI would show a failure for a send that still runs.
        assert!(
            !events.iter().any(|e| matches!(
                e,
                EngineEvent::TransferDone { .. } | EngineEvent::TransferFailed { .. }
            )),
            "a backed-off attempt sends no end event, got {events:?}"
        );
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(
            row.state, "pending",
            "a real transport failure backs off and retries"
        );
        assert_eq!(row.attempts, 1, "and it counts the attempt");
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "paused",
            "still retrying, not failed"
        );
        assert_eq!(
            db.get_item(&id, 0).unwrap(),
            None,
            "a transport failure quarantines nothing, and invents no item row"
        );
    }

    /// The LAST allowed attempt is an end, so the sender says so. The attempt
    /// before it is a retry and says nothing (the unreachable-peer test above).
    #[tokio::test]
    async fn the_last_attempt_that_gives_up_sends_transfer_failed() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(
                    |_p: [u8; 16]| -> crate::session::BoxFutureConn<crate::net::secure::MemConn> {
                        Box::pin(async {
                            Err(CoreError::Io(std::io::Error::new(
                                std::io::ErrorKind::ConnectionRefused,
                                "peer gone",
                            )))
                        })
                    },
                ) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));
        assert!(db.mark_outbox_sending(&id).unwrap());
        // The first dial was 30 minutes ago. The drain reads the stored clock.
        set_first_dial(
            &db,
            &id,
            Some(crate::manifest::now_ms() as i64 / 1000 - DELIVERY_LIMIT_SECS),
        );
        let row = db.get_outbox(&id).unwrap().unwrap();
        let (tx, mut rx) = broadcast::channel(64);
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx,
                sessions,
                wake: mpsc::channel(1).0.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;
        let mut seen = Vec::new();
        while let Ok(e) = rx.try_recv() {
            seen.push(e);
        }
        assert!(
            seen.iter().any(|e| matches!(
                e,
                EngineEvent::TransferFailed { transfer_id, error }
                    if *transfer_id == id && error == "Not delivered after 30 minutes"
            )),
            "the give-up sends TransferFailed, got {seen:?}"
        );
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "failed");
    }

    /// Drain one claimed row against a dial that always fails. Returns the
    /// trace lines of the drain.
    async fn drain_refused(
        db: &Arc<Db>,
        staging: &Arc<Staging>,
        row: OutboxRow,
    ) -> Vec<crate::observability::TraceLine> {
        let obs = Arc::new(Observability::default());
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx: broadcast::channel(64).0,
                sessions: refusing_registry(),
                wake: mpsc::channel(1).0.downgrade(),
                observability: obs.clone(),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;
        obs.snapshot()
    }

    /// Write the stored delivery clock of a row. The drain reads this value,
    /// not the copy in its in-memory row.
    fn set_first_dial(db: &Db, id: &[u8; 16], at: Option<i64>) {
        db.conn()
            .execute(
                "UPDATE outbox SET first_dial_at = ?2 WHERE id = ?1",
                rusqlite::params![&id[..], at],
            )
            .unwrap();
    }

    /// The context of one drain. The trace buffer is new.
    fn drain_ctx(
        db: &Arc<Db>,
        staging: &Arc<Staging>,
        sessions: SharedSessions<crate::net::secure::MemConn>,
    ) -> DrainCtx<crate::net::secure::MemConn> {
        DrainCtx {
            db: db.clone(),
            staging: staging.clone(),
            tx: broadcast::channel(64).0,
            sessions,
            wake: mpsc::channel(1).0.downgrade(),
            observability: Arc::new(Observability::default()),
            peer_versions: Arc::default(),
        }
    }

    /// Final review A1. A claimed row whose drain waits for the session of
    /// its peer. The peer session is held by an earlier transfer. Returns
    /// the held session lock and the drain task. The drain is blocked on the
    /// session lock when this returns.
    async fn drain_behind_a_held_session(
        db: &Arc<Db>,
        staging: &Arc<Staging>,
        id: [u8; 16],
    ) -> (
        tokio::sync::OwnedMutexGuard<crate::session::Session<crate::net::secure::MemConn>>,
        tokio::task::JoinHandle<()>,
    ) {
        let (sessions, _received) = capturing_peer_registry();
        let handle = SessionRegistry::get_or_connect(&sessions, [9u8; 16])
            .await
            .unwrap();
        let held = handle.clone().lock_owned().await;
        assert!(db.mark_outbox_sending(&id).unwrap());
        let row = db.get_outbox(&id).unwrap().unwrap();
        let drain = tokio::spawn(drain_outbox_row(drain_ctx(db, staging, sessions), row));
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert!(!drain.is_finished(), "the drain waits for the session");
        (held, drain)
    }

    // Final review A1, spec section 15: a batch row that waits for the
    // session of its peer does not use the 30 minute limit.
    #[tokio::test]
    async fn a_row_waiting_for_the_session_does_not_start_its_clock() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let (held, drain) = drain_behind_a_held_session(&db, &staging, id).await;
        assert_eq!(
            db.get_outbox(&id).unwrap().unwrap().first_dial_at,
            None,
            "a row that waits for the session has no clock"
        );
        drop(held);
        drain.await.unwrap();
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "done");
    }

    // Final review A1: the clock starts when the row gets the session, not
    // at the claim. The test waits for the next wall-clock second, so a
    // clock from the claim is lower than the release time.
    #[tokio::test]
    async fn the_clock_starts_when_the_row_gets_the_session() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let claimed = crate::manifest::now_ms() as i64 / 1000;
        let (held, drain) = drain_behind_a_held_session(&db, &staging, id).await;
        while crate::manifest::now_ms() as i64 / 1000 <= claimed {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let released = crate::manifest::now_ms() as i64 / 1000;
        drop(held);
        drain.await.unwrap();
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(row.state, "done");
        assert!(
            row.first_dial_at.is_some_and(|t| t >= released),
            "the clock {:?} starts at the session, not at the claim {claimed}",
            row.first_dial_at
        );
    }

    // Final review A1 and the Task 4b minor 1. A user Retry clears the
    // stored clock after the due query read the row. The drain must not use
    // the old clock of its in-memory copy.
    #[tokio::test]
    async fn a_user_retry_between_claim_and_session_start_does_not_leave_a_stale_clock() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let now = crate::manifest::now_ms() as i64 / 1000;
        // The row gave up 30 minutes after its first dial.
        set_first_dial(&db, &id, Some(now - DELIVERY_LIMIT_SECS));
        assert!(db.mark_outbox_sending(&id).unwrap());
        assert!(db.mark_outbox_terminal_failed(&id, "test").unwrap());
        // The due query reads the row. Then the user taps Retry.
        let stale = db.get_outbox(&id).unwrap().unwrap();
        assert!(stale.first_dial_at.is_some());
        assert!(db.retry_outbox_now(&id).unwrap());
        assert!(db.mark_outbox_sending(&id).unwrap());
        drain_refused(&db, &staging, stale).await;
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(row.state, "pending", "the retried row does not give up");
        assert!(row.first_dial_at.is_some_and(|t| t >= now), "a new clock");
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "paused");
    }

    // Spec section 15: a row that waits in the queue does not use the limit.
    // The clock starts when the row first gets the session. A dial that
    // fails before any session starts the clock at its failure.
    #[tokio::test]
    async fn a_queued_row_does_not_use_the_limit() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        let now = crate::manifest::now_ms() as i64 / 1000;
        // The row waited in the queue for two limits before its first claim.
        db.conn()
            .execute(
                "UPDATE outbox SET created_at = ?2 WHERE id = ?1",
                rusqlite::params![&id[..], now - 2 * DELIVERY_LIMIT_SECS],
            )
            .unwrap();
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(row.first_dial_at, None, "a queued row has no clock");
        assert!(db.mark_outbox_sending(&id).unwrap());
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(
            row.first_dial_at, None,
            "the claim does not start the clock"
        );
        drain_refused(&db, &staging, row).await;
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert!(row.first_dial_at.is_some_and(|t| t >= now));
        assert_eq!(row.state, "pending");
        assert_eq!(db.get_transfer(&id).unwrap().unwrap().state, "paused");
    }

    // M1 (Task 4a review): the give-up always writes its trace line. Only the
    // `paused` lines are rate-limited. Attempt 7 is not a multiple of 15, so
    // a `paused` settle at attempt 7 writes no line.
    #[tokio::test]
    async fn a_give_up_always_records_its_trace_line() {
        let settled = |lines: &[crate::observability::TraceLine], s: &str| {
            lines
                .iter()
                .any(|l| l.message.ends_with(&format!("settled {s}")))
        };
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let now = crate::manifest::now_ms() as i64 / 1000;

        let id = enqueued_file(&db, &staging);
        assert!(db.mark_outbox_sending(&id).unwrap());
        set_first_dial(&db, &id, Some(now - 60));
        let mut row = db.get_outbox(&id).unwrap().unwrap();
        row.attempts = 7;
        let lines = drain_refused(&db, &staging, row).await;
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "pending");
        assert!(!settled(&lines, "paused"), "a paused line is rate-limited");

        assert!(db.mark_outbox_sending(&id).unwrap());
        set_first_dial(&db, &id, Some(now - DELIVERY_LIMIT_SECS));
        let mut row = db.get_outbox(&id).unwrap().unwrap();
        row.attempts = 7;
        let lines = drain_refused(&db, &staging, row).await;
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "failed");
        assert!(settled(&lines, "failed"), "the give-up line: {lines:?}");
    }

    /// The receiver reports only the FIRST failed item and AckMsg has room for
    /// exactly one index, so a manifest with three items can hide two more
    /// quarantines. The sender must record ONLY the index it was told about:
    /// marking the others would be a guess, and a guess here writes
    /// 'quarantined' onto files the receiver may well have accepted.
    #[tokio::test]
    async fn only_the_item_the_ack_names_is_marked_quarantined() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));

        let src = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        let mut items = Vec::new();
        for i in 0..3u32 {
            let f = src.path().join(format!("{i}.bin"));
            std::fs::write(&f, b"data").unwrap();
            items.push(
                crate::manifest::Item::from_file(i, &f, crate::manifest::CHUNK_SIZE_DEFAULT)
                    .unwrap(),
            );
            files.push(f);
        }
        let manifest = Manifest::batch(
            crate::manifest::DeviceRef {
                device_id: [9u8; 16],
                name: "local".into(),
            },
            items,
        )
        .unwrap();
        let id = crate::outbox::enqueue(&db, &staging, &[9u8; 16], &manifest, &files).unwrap();

        // The peer quarantines item 1 only, so a non-zero index goes over the
        // wire and the test can prove the sender marks THAT item and no other.
        let (sessions, _connects) = stub_peer_registry(false, 1);

        drain_one(&db, &staging, sessions, id).await;

        assert_eq!(
            db.get_item(&id, 1).unwrap().unwrap().state,
            "quarantined",
            "the named item carries the verdict"
        );
        for idx in [0u32, 2] {
            assert!(
                db.get_item(&id, idx).unwrap().is_none(),
                "item {idx} was never named by the ack, so the sender must not invent a row for it"
            );
        }
        assert_eq!(
            db.get_outbox(&id).unwrap().unwrap().state,
            "failed",
            "the outbox row still settles: the verdict is real even though it is partial"
        );
    }

    /// A connection that dies AFTER the chunks but BEFORE the ack is not a
    /// verdict and cannot be one: the receiver never told us anything. So it
    /// must still take the blind re-dial inside send_secure_with, which is the
    /// fail-closed behaviour B4 must not narrow.
    #[tokio::test]
    async fn a_close_after_the_chunks_still_re_dials_and_retries() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);

        let connects = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = connects.clone();
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(move |_p: [u8; 16]| {
                    let c = c.clone();
                    Box::pin(async move {
                        c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let (mine, mut theirs) = crate::net::secure::SecureConnection::<
                            crate::net::secure::MemConn,
                        >::test_pair();
                        tokio::spawn(async move {
                            use crate::net::FrameTransport;
                            let mut chunks = 0usize;
                            loop {
                                match theirs.recv().await {
                                    Ok(Some(f)) if f.kind == RecordType::Chunk => chunks += 1,
                                    Ok(Some(_)) => {}
                                    Ok(None) | Err(_) => return,
                                }
                                // All the bytes have arrived; hang up without
                                // an ack, the worst case for the receiver.
                                if chunks > 0 {
                                    return;
                                }
                            }
                        });
                        Ok(mine)
                    })
                        as crate::session::BoxFutureConn<crate::net::secure::MemConn>
                }) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));

        drain_one(&db, &staging, sessions, id).await;

        assert_eq!(
            connects.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "a real transport failure still earns the blind re-dial"
        );
        let row = db.get_outbox(&id).unwrap().unwrap();
        assert_eq!(row.state, "pending", "and it is still retryable");
        assert_eq!(row.attempts, 1, "counting exactly one drain attempt");
        assert_eq!(
            db.get_transfer(&id).unwrap().unwrap().state,
            "paused",
            "not failed: the receiver never returned a verdict"
        );
        assert!(
            db.get_item(&id, 0).unwrap().is_none(),
            "no verdict means no item row and nothing quarantined"
        );
    }

    #[test]
    fn retries_wait_until_the_limit_then_go_terminal() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&OutboxRow {
            id: [1u8; 16],
            payload_id: [2u8; 16],
            peer_device_id: [3u8; 16],
            manifest: vec![],
            total_bytes: 0,
            attempts: 0,
            next_attempt_at: 0,
            // A drain always settles the row it claimed, so the fixture starts
            // 'pending' and the test claims it (I-2 guards the 'sending' state).
            state: "pending".into(),
            created_at: 0,
            updated_at: 0,
            first_dial_at: None,
        })
        .unwrap();

        // Every attempt before the limit goes back to pending with a bumped
        // count and the 2 s wait. The attempt count never ends the row.
        let mut want = 0;
        for now in (0..DELIVERY_LIMIT_SECS).step_by(2) {
            want += 1;
            assert!(
                db.mark_outbox_sending(&[1u8; 16]).unwrap(),
                "the drain re-claims the row it just re-pended"
            );
            settle_failed_attempt(&db, &[1u8; 16], now, 0, Some(0), None).unwrap();
            let row = db.get_outbox(&[1u8; 16]).unwrap().unwrap();
            assert_eq!(row.state, "pending", "attempt {want} must wait");
            assert_eq!(row.attempts, want);
            assert_eq!(row.next_attempt_at, now + 2);
        }
        assert_eq!(want, 900);

        // The limit is terminal: a row that never leaves 'failed' is the bug.
        db.mark_outbox_sending(&[1u8; 16]).unwrap();
        settle_failed_attempt(&db, &[1u8; 16], DELIVERY_LIMIT_SECS, 0, Some(0), None).unwrap();
        assert_eq!(db.get_outbox(&[1u8; 16]).unwrap().unwrap().state, "failed");
    }

    /// R-T12-7: set_item_state matches zero rows for an unknown item, so a bare
    /// call would return Ok(()) on garbage. These three cases pin the guards.
    #[test]
    fn retry_item_refuses_garbage_and_rearms_a_real_item() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();

        assert!(matches!(
            retry_item_with(&db, [8u8; 16], 0),
            Err(CoreError::Protocol(_))
        ));

        db.upsert_transfer(&crate::store::transfers::TransferRow {
            transfer_id: [1u8; 16],
            payload_id: [2u8; 16],
            peer_device_id: [3u8; 16],
            direction: "in".into(),
            kind: "media".into(),
            state: "done".into(),
            bytes_total: 10,
            bytes_done: 10,
            item_count: 1,
            created_at: 1,
            updated_at: 1,
            manifest: vec![],
            error: None,
        })
        .unwrap();

        assert!(matches!(
            retry_item_with(&db, [1u8; 16], 5),
            Err(CoreError::Protocol(_))
        ));

        db.upsert_item(&crate::store::transfers::ItemRow {
            transfer_id: [1u8; 16],
            item_index: 5,
            item_type: "document".into(),
            name: Some("a.bin".into()),
            mime: None,
            size: Some(10),
            hash: None,
            dest_path: None,
            state: "quarantined".into(),
        })
        .unwrap();

        assert_eq!(
            retry_item_with(&db, [1u8; 16], 5).unwrap(),
            Some([3u8; 16]),
            "the transfer's peer is who to poke"
        );
        assert_eq!(
            db.get_item(&[1u8; 16], 5).unwrap().unwrap().state,
            "pending"
        );
    }

    // ------------------------------------------------- Task 4a: retry ---
    // Spec sections 2, 15, and 16. Each test gives an explicit `now`, so a
    // fixture with `created_at: 0` does not expire by accident.

    fn sending_row(id: u8, created_at: i64) -> OutboxRow {
        OutboxRow {
            id: [id; 16],
            payload_id: [id; 16],
            peer_device_id: [3u8; 16],
            manifest: vec![],
            total_bytes: 0,
            attempts: 0,
            next_attempt_at: 0,
            state: "sending".into(),
            created_at,
            updated_at: created_at,
            first_dial_at: None,
        }
    }

    #[test]
    fn limit_pauses_at_1799_and_fails_at_1800() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&sending_row(1, 1_000)).unwrap();
        assert_eq!(DELIVERY_LIMIT_SECS, 1_800);
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], 1_000 + 1_799, 0, Some(1_000), None).unwrap(),
            Some("paused")
        );
        let row = db.get_outbox(&[1u8; 16]).unwrap().unwrap();
        assert_eq!(row.state, "pending");
        assert_eq!(row.next_attempt_at, 1_000 + 1_799 + 2);
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], 1_000 + 1_800, 0, Some(1_000), None).unwrap(),
            Some("failed")
        );
        assert_eq!(db.get_outbox(&[1u8; 16]).unwrap().unwrap().state, "failed");
    }

    #[test]
    fn clock_jump_back_does_not_fail() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&sending_row(1, 50_000)).unwrap();
        // The clock jumped back. `now` is before the first dial, so the
        // difference is negative and the row keeps retrying.
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], 1_000, 1, Some(50_000), None).unwrap(),
            Some("paused")
        );
        assert_eq!(
            db.get_outbox(&[1u8; 16]).unwrap().unwrap().next_attempt_at,
            1_003
        );
        // The subtraction saturates. It does not wrap into a large positive value.
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], i64::MIN, 0, Some(i64::MAX), None).unwrap(),
            Some("paused")
        );
    }

    #[test]
    fn null_first_dial_at_does_not_fail() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&sending_row(1, 0)).unwrap();
        assert_eq!(
            settle_failed_attempt(&db, &[1u8; 16], 1_000_000, 0, None, None).unwrap(),
            Some("paused")
        );
        assert_eq!(
            db.get_outbox(&[1u8; 16]).unwrap().unwrap().next_attempt_at,
            1_000_002
        );
    }

    fn refusing_registry() -> SharedSessions<crate::net::secure::MemConn> {
        Arc::new(Mutex::new(SessionRegistry::new(
            std::time::Duration::from_secs(30),
            Box::new(
                |_p: [u8; 16]| -> crate::session::BoxFutureConn<crate::net::secure::MemConn> {
                    Box::pin(async {
                        Err(CoreError::Io(std::io::Error::new(
                            std::io::ErrorKind::ConnectionRefused,
                            "peer gone",
                        )))
                    })
                },
            ) as crate::session::BoxConnect<crate::net::secure::MemConn>,
        )))
    }

    // Spec section 16: every dial uses a 3 s deadline. The fake dial never
    // answers. The clock is paused, so each dial ends at exactly 3 s.
    #[tokio::test(start_paused = true)]
    async fn a_dial_that_never_answers_fails_after_3_seconds() {
        assert_eq!(SEND_CONNECT_DEADLINE, std::time::Duration::from_secs(3));
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        type Spans = Arc<std::sync::Mutex<Vec<(std::time::Duration, String)>>>;
        let spans: Spans = Arc::default();
        let seen = spans.clone();
        let sessions: SharedSessions<crate::net::secure::MemConn> =
            Arc::new(Mutex::new(SessionRegistry::new(
                std::time::Duration::from_secs(30),
                Box::new(move |_p: [u8; 16]| {
                    let seen = seen.clone();
                    Box::pin(async move {
                        let start = tokio::time::Instant::now();
                        let r = dial_within_deadline(std::future::pending::<
                            Result<crate::net::secure::MemConn>,
                        >())
                        .await;
                        let e = r.err().expect("a silent dial must fail");
                        seen.lock().unwrap().push((start.elapsed(), e.to_string()));
                        Err(e)
                    })
                        as crate::session::BoxFutureConn<crate::net::secure::MemConn>
                }) as crate::session::BoxConnect<crate::net::secure::MemConn>,
            )));
        for attempt in 1..=2u32 {
            drain_one(&db, &staging, sessions.clone(), id).await;
            let row = db.get_outbox(&id).unwrap().unwrap();
            assert_eq!(row.state, "pending", "attempt {attempt} retries");
            assert_eq!(row.attempts, attempt);
        }
        let spans = spans.lock().unwrap();
        assert!(!spans.is_empty());
        for (took, why) in spans.iter() {
            assert_eq!(*took, std::time::Duration::from_secs(3), "{why}");
            assert!(why.contains("connect timed out"), "{why}");
        }
    }

    fn trusted(db: &Db, peer: &Identity) {
        db.upsert_pairing(&Pairing {
            peer_device_id: peer.device_id(),
            state: "trusted".into(),
            paired_at: 0,
            verify_key: peer.public().ed25519,
            static_dh_pub: peer.public().x25519,
            label: None,
        })
        .unwrap();
    }

    fn found(addr: SocketAddr, id: [u8; 16]) -> DeviceInfo {
        DeviceInfo {
            device_id: id,
            name: "peer".into(),
            addr,
            paired: true,
        }
    }

    /// A responder that accepts `n` connections and runs the real receive
    /// handshake with `secret`. It reports each result: a manifest or an error.
    fn responder(
        listener: tokio::net::TcpListener,
        secret: [u8; 32],
        initiator: [u8; 32],
        n: usize,
    ) -> tokio::task::JoinHandle<Vec<Result<Manifest>>> {
        tokio::spawn(async move {
            let out = tempfile::tempdir().unwrap();
            let mut results = Vec::new();
            for _ in 0..n {
                let Ok((mut conn, _)) = tcp::accept(&listener).await else {
                    break;
                };
                results.push(
                    recv_secure_transfer(
                        &mut conn,
                        &secret,
                        &initiator,
                        None,
                        out.path(),
                        None,
                        |_, _, _, _, _| {},
                        |_| {},
                    )
                    .await,
                );
            }
            results
        })
    }

    // Spec section 15: a dial to a dead address fails, and the next dial
    // reads the device map again. A peer picks a new port at each launch.
    #[tokio::test]
    async fn a_stale_address_is_replaced_by_the_fresh_discovery_address_on_the_next_dial() {
        let me = Arc::new(Identity::generate().unwrap());
        let peer = Identity::generate().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        trusted(&db, &peer);
        // A port that nothing listens on.
        let (dead, stale) = tcp::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
        drop(dead);
        let devices: SharedDevices = Arc::new(Mutex::new(HashMap::from([(
            peer.device_id(),
            found(stale, peer.device_id()),
        )])));
        let connect = tcp_connector(db.clone(), me.clone(), devices.clone());
        assert!(
            connect(peer.device_id()).await.is_err(),
            "the stale port does not answer"
        );

        let (listener, fresh) = tcp::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
        let server = responder(
            listener,
            peer.static_secret().to_bytes(),
            me.public().x25519,
            1,
        );
        devices
            .lock()
            .await
            .insert(peer.device_id(), found(fresh, peer.device_id()));
        let conn = connect(peer.device_id())
            .await
            .expect("the next dial uses the fresh address");
        drop(conn);
        let results = server.await.unwrap();
        assert_eq!(results.len(), 1, "the fresh address got the dial");
    }

    // Security rule: the dial pins the stored static key. A listener with a
    // different key fails the handshake, so no manifest leaves. A failed dial
    // does not revoke the peer.
    #[tokio::test]
    async fn a_dial_to_a_wrong_key_address_fails_before_any_manifest_leaves() {
        let me = Arc::new(Identity::generate().unwrap());
        let peer = Identity::generate().unwrap();
        let impostor = Identity::generate().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        trusted(&db, &peer);
        let (listener, addr) = tcp::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
        let server = responder(
            listener,
            impostor.static_secret().to_bytes(),
            me.public().x25519,
            1,
        );
        let devices: SharedDevices = Arc::new(Mutex::new(HashMap::from([(
            peer.device_id(),
            found(addr, peer.device_id()),
        )])));
        let sessions: SharedSessions = Arc::new(Mutex::new(SessionRegistry::new(
            std::time::Duration::from_secs(30),
            tcp_connector(db.clone(), me.clone(), devices),
        )));
        let manifest = Manifest::text("must not leave");
        let sent = send_secure_with(
            &sessions,
            peer.device_id(),
            &manifest,
            &[],
            &broadcast::channel(8).0,
            &db,
            None,
        )
        .await;
        assert!(sent.is_err(), "the handshake must fail");
        let results = tokio::time::timeout(std::time::Duration::from_secs(20), server)
            .await
            .expect("the responder ends")
            .unwrap();
        assert_eq!(results.len(), 1, "the impostor got the dial");
        for r in &results {
            assert!(r.is_err(), "no manifest reached the impostor: {r:?}");
        }
        assert_eq!(
            db.get_pairing(&peer.device_id()).unwrap().unwrap().state,
            "trusted",
            "a failed dial must not revoke the peer"
        );
    }

    // Spec section 2: the batch gap. With a 1 hour poll, only the wake at
    // the end of a row can start the next row.
    #[tokio::test]
    async fn next_row_starts_when_the_previous_row_finishes() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let first =
            crate::outbox::enqueue(&db, &staging, &[3u8; 16], &Manifest::text("first"), &[])
                .unwrap();
        let (sessions, _) = stub_peer_registry(true, 0);
        let gate = Arc::new(tokio::sync::Notify::new());
        let worker = {
            let db = db.clone();
            let staging = staging.clone();
            let gate = gate.clone();
            OutboxWorker::spawn_with_policy(
                db.clone(),
                DrainPolicy {
                    poll_interval: std::time::Duration::from_secs(3_600),
                    ..DrainPolicy::default()
                },
                move |row, wake| {
                    let ctx = DrainCtx {
                        db: db.clone(),
                        staging: staging.clone(),
                        tx: broadcast::channel(64).0,
                        sessions: sessions.clone(),
                        wake,
                        observability: Arc::new(Observability::default()),
                        peer_versions: Arc::default(),
                    };
                    let gate = gate.clone();
                    tokio::spawn(async move {
                        if row.id == first {
                            gate.notified().await;
                        }
                        drain_outbox_row(ctx, row).await;
                    });
                },
            )
        };
        worker.wake(DrainTrigger::ManualRetry);
        let state = |id: &[u8; 16]| db.get_outbox(id).unwrap().unwrap().state;
        for _ in 0..500 {
            if state(&first) == "sending" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(state(&first), "sending", "the first row is in flight");
        // The second row is due now, but nothing wakes the worker for it.
        let second =
            crate::outbox::enqueue(&db, &staging, &[4u8; 16], &Manifest::text("second"), &[])
                .unwrap();
        gate.notify_one();
        for _ in 0..500 {
            if state(&second) == "done" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(state(&first), "done");
        assert_eq!(
            state(&second),
            "done",
            "the end of the first row starts the second row"
        );
        worker.shutdown();
    }

    #[tokio::test]
    async fn no_wake_when_a_row_fails() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        let root = tempfile::tempdir().unwrap();
        let staging = Arc::new(Staging::new(root.path().to_path_buf()));
        let id = enqueued_file(&db, &staging);
        assert!(db.mark_outbox_sending(&id).unwrap());
        let row = db.get_outbox(&id).unwrap().unwrap();
        let (wake_tx, mut wake_rx) = mpsc::channel::<DrainTrigger>(8);
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx: broadcast::channel(64).0,
                sessions: refusing_registry(),
                wake: wake_tx.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;
        assert_eq!(db.get_outbox(&id).unwrap().unwrap().state, "pending");
        assert!(
            wake_rx.try_recv().is_err(),
            "a failed row must not wake the worker"
        );

        // Control: the same drain wakes the worker when the row ends in done.
        let ok = enqueued_file(&db, &staging);
        assert!(db.mark_outbox_sending(&ok).unwrap());
        let row = db.get_outbox(&ok).unwrap().unwrap();
        drain_outbox_row(
            DrainCtx {
                db: db.clone(),
                staging: staging.clone(),
                tx: broadcast::channel(64).0,
                sessions: stub_peer_registry(true, 0).0,
                wake: wake_tx.downgrade(),
                observability: Arc::new(Observability::default()),
                peer_versions: Arc::default(),
            },
            row,
        )
        .await;
        assert_eq!(db.get_outbox(&ok).unwrap().unwrap().state, "done");
        assert!(wake_rx.try_recv().is_ok(), "a done row wakes the worker");
    }
}
