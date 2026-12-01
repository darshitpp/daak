use super::Db;
use crate::error::Result;
use rusqlite::OptionalExtension;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxRow {
    pub id: [u8; 16],
    pub payload_id: [u8; 16],
    pub peer_device_id: [u8; 16],
    pub manifest: Vec<u8>,
    pub total_bytes: u64,
    pub attempts: u32,
    pub next_attempt_at: i64,
    pub state: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// The time in seconds of the first dial (spec section 15). The 30 minute
    /// limit counts from it. `None` until the row first gets the session of
    /// its peer (or first fails before a session), and again after a user
    /// Retry. The claim does not set it. See `Db::start_outbox_clock`.
    pub first_dial_at: Option<i64>,
}

/// The shortest time in seconds since the last attempt on a row before
/// `wake_outbox_for_peer` makes that row due.
pub const WAKE_MIN_IDLE_SECS: i64 = 30;

/// Every retry waits this time in seconds before the jitter (spec section 2).
pub(crate) const RETRY_WAIT_SECS: i64 = 2;

/// The spec target in seconds from a failed attempt to the start of the next
/// attempt (spec section 2): the 2 s wait, a jitter of at most 1 s, and the
/// 1 s worker poll. A test reads it. No code path waits on it.
pub const RETRY_CYCLE_TARGET_SECS: i64 = 4;

/// The retry wait in seconds: 2 s plus a jitter of 0 s or 1 s. The jitter is
/// a caller-supplied random value. The attempt count does not change the wait.
/// Battery saver does not change it either.
pub fn backoff_delay_with(jitter: u64) -> i64 {
    RETRY_WAIT_SECS + (jitter % 2) as i64
}

/// Shared by `enqueue_outbox` and the atomic two-table enqueue, so both write
/// byte-identical rows.
pub(crate) fn insert_outbox(c: &rusqlite::Connection, o: &OutboxRow) -> Result<()> {
    c.execute(
        r#"INSERT INTO outbox
             (id, payload_id, peer_device_id, manifest, total_bytes, attempts,
              next_attempt_at, state, created_at, updated_at, first_dial_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)"#,
        rusqlite::params![
            &o.id[..],
            &o.payload_id[..],
            &o.peer_device_id[..],
            o.manifest,
            o.total_bytes as i64,
            o.attempts as i64,
            o.next_attempt_at,
            o.state,
            o.created_at,
            o.updated_at,
            o.first_dial_at,
        ],
    )?;
    Ok(())
}

impl Db {
    pub fn enqueue_outbox(&self, o: &OutboxRow) -> Result<()> {
        insert_outbox(&self.conn(), o)
    }

    /// A queued share is ONE fact recorded in TWO tables. Inserting them in
    /// separate statements meant a failure between them left a durable,
    /// draining outbox row with no `transfers` row -- invisible to listTransfers
    /// and un-cancelable. One transaction, or neither.
    pub fn enqueue_outbox_with_transfer(
        &self,
        o: &OutboxRow,
        t: &crate::store::transfers::TransferRow,
        sources: &[(u32, String)],
    ) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        insert_outbox(&tx, o)?;
        crate::store::transfers::insert_transfer(&tx, t)?;
        for (index, path) in sources {
            crate::store::transfers::put_outbound_source(&tx, &t.transfer_id, *index, path)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn due_outbox(&self, now: i64) -> Result<Vec<OutboxRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, payload_id, peer_device_id, manifest, total_bytes, attempts,
                    next_attempt_at, state, created_at, updated_at, first_dial_at
               FROM outbox WHERE state = 'pending' AND next_attempt_at <= ?1
               ORDER BY created_at",
        )?;
        let rows = stmt.query_map(rusqlite::params![now], row_to_outbox)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// The pending rows of ONE peer that are due now. A peer coming online
    /// drains only its own rows, so a returning peer does not re-run every
    /// other peer's queue.
    pub fn due_outbox_for_peer(&self, peer: &[u8; 16], now: i64) -> Result<Vec<OutboxRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, payload_id, peer_device_id, manifest, total_bytes, attempts,
                    next_attempt_at, state, created_at, updated_at, first_dial_at
               FROM outbox WHERE state = 'pending' AND peer_device_id = ?2 AND next_attempt_at <= ?1
               ORDER BY created_at",
        )?;
        let rows = stmt.query_map(rusqlite::params![now, &peer[..]], row_to_outbox)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Make the pending rows of ONE peer due now. The engine calls this once
    /// for each offline-to-online change of the peer. The idle guard skips a
    /// row that the drain tried less than `WAKE_MIN_IDLE_SECS` ago. It limits
    /// a forged or flapping signal. This method does not change `attempts`.
    /// It returns the number of rows changed.
    pub fn wake_outbox_for_peer(&self, peer: &[u8; 16], now: i64) -> Result<usize> {
        let n = self.conn().execute(
            "UPDATE outbox SET next_attempt_at = ?2
             WHERE state = 'pending' AND peer_device_id = ?1
               AND next_attempt_at > ?2 AND updated_at <= ?2 - ?3",
            rusqlite::params![&peer[..], now, WAKE_MIN_IDLE_SECS],
        )?;
        Ok(n)
    }

    /// Every row of ONE peer, in any state. Used to prove a reconnect drained
    /// each queued row exactly once.
    pub fn list_outbox_for_peer(&self, peer: &[u8; 16]) -> Result<Vec<OutboxRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, payload_id, peer_device_id, manifest, total_bytes, attempts,
                    next_attempt_at, state, created_at, updated_at, first_dial_at
               FROM outbox WHERE peer_device_id = ?1 ORDER BY created_at",
        )?;
        let rows = stmt.query_map(rusqlite::params![&peer[..]], row_to_outbox)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// The number of rows for one peer that are not yet sent. Used by the
    /// presence queue-depth signal, so the UI can show "N queued".
    /// The payload ids of every outbox row that is not delivered or canceled.
    /// Their staged files must survive the startup sweep: a `failed` row can
    /// still be retried. A `canceled` row never sends, so the sweep removes
    /// what a failed cleanup left.
    pub fn live_outbox_payload_ids(&self) -> Result<Vec<[u8; 16]>> {
        let conn = self.conn();
        let mut stmt =
            conn.prepare("SELECT payload_id FROM outbox WHERE state NOT IN ('done','canceled')")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        let mut out = Vec::new();
        for r in rows {
            if let Ok(id) = <[u8; 16]>::try_from(r?.as_slice()) {
                out.push(id);
            }
        }
        Ok(out)
    }

    pub fn count_outbox_for_peer(&self, peer: &[u8; 16]) -> Result<u64> {
        let n: i64 = self.conn().query_row(
            "SELECT COUNT(1) FROM outbox WHERE peer_device_id = ?1 AND state IN ('pending','sending')",
            rusqlite::params![&peer[..]],
            |r| r.get(0),
        )?;
        Ok(n as u64)
    }

    pub fn get_outbox(&self, id: &[u8; 16]) -> Result<Option<OutboxRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, payload_id, peer_device_id, manifest, total_bytes, attempts,
                    next_attempt_at, state, created_at, updated_at, first_dial_at
               FROM outbox WHERE id = ?1",
        )?;
        let mut rows = stmt.query(rusqlite::params![&id[..]])?;
        match rows.next()? {
            Some(r) => Ok(Some(row_to_outbox(r)?)),
            None => Ok(None),
        }
    }

    /// True only for the caller that actually moved the row. B2: the drain
    /// gates its `transfers` write on this, so a canceled row is never
    /// relabelled 'done' in the transfers table.
    pub fn mark_outbox_awaiting_ack(&self, id: &[u8; 16]) -> Result<bool> {
        let n = self.conn().execute(
            // Guards the "sending -> awaiting_ack" edge: a drain whose send
            // completed after the user canceled must not re-label the row.
            "UPDATE outbox SET state = 'awaiting_ack', updated_at = ?2
             WHERE id = ?1 AND state = 'sending'",
            rusqlite::params![&id[..], crate::manifest::now_ms() as i64 / 1000],
        )?;
        Ok(n > 0)
    }

    /// Terminal failure. `error` is logged, not persisted: the outbox table has
    /// no last_error column and this task does not add one (see task report).
    /// True only for the caller that actually moved the row; see
    /// `mark_outbox_awaiting_ack`.
    pub fn mark_outbox_terminal_failed(&self, id: &[u8; 16], error: &str) -> Result<bool> {
        tracing::warn!(
            "outbox row {} failed permanently: {error}",
            crate::diag::short_id(id)
        );
        let n = self.conn().execute(
            // Guards the "pending/sending -> failed" edge: the drain's give-up
            // path acts on a sending row (a cancel uses `cancel_outbox`); a row
            // already "failed" or "done" is left alone, so a late terminal
            // settle cannot relabel a delivered row.
            "UPDATE outbox SET state = 'failed', updated_at = ?2
             WHERE id = ?1 AND state IN ('pending','sending')",
            rusqlite::params![&id[..], crate::manifest::now_ms() as i64 / 1000],
        )?;
        Ok(n > 0)
    }

    /// Claim a row for a cancel. True only for the caller that moved the row
    /// from `pending`, `sending`, or `failed` to `canceled`. The cancel deletes
    /// the staged files only after this claim. A row in `awaiting_ack` or
    /// `done` is not claimed. No query selects `canceled`, so the worker, a
    /// drain settle, and a retry leave the row alone.
    pub fn cancel_outbox(&self, id: &[u8; 16]) -> Result<bool> {
        let n = self.conn().execute(
            "UPDATE outbox SET state = 'canceled', updated_at = ?2
             WHERE id = ?1 AND state IN ('pending','sending','failed')",
            rusqlite::params![&id[..], crate::manifest::now_ms() as i64 / 1000],
        )?;
        Ok(n > 0)
    }

    // ponytail: no engine caller yet; wire it in when outbox rows are pruned.
    pub fn delete_outbox(&self, id: &[u8; 16]) -> Result<()> {
        self.conn().execute(
            "DELETE FROM outbox WHERE id = ?1",
            rusqlite::params![&id[..]],
        )?;
        Ok(())
    }

    /// Remove every queued row for one peer. Returns the number of rows removed.
    ///
    /// Revocation is terminal: a revoked peer has no live session and no
    /// pairing, so a queued row for it can never drain. The purge is per-peer
    /// because revoke acts on a peer, not on one payload id.
    pub fn delete_outbox_for_peer(&self, peer: &[u8; 16]) -> Result<usize> {
        let n = self.conn().execute(
            "DELETE FROM outbox WHERE peer_device_id = ?1",
            rusqlite::params![&peer[..]],
        )?;
        Ok(n)
    }

    /// True only if the row was re-armed. Guards the "failed -> pending" edge of
    /// the outbox state machine: manual retry must not re-arm a row a drain has
    /// already claimed ("sending" -> double drain) or already delivered ("done"
    /// -> duplicate delivery). Every canceled row lives in "canceled". Its
    /// staged files are gone, so it is not re-armed.
    /// A user Retry restarts the delivery clock: `first_dial_at` becomes null.
    pub fn retry_outbox_now(&self, id: &[u8; 16]) -> Result<bool> {
        let now = crate::manifest::now_ms() as i64 / 1000;
        let n = self.conn().execute(
            "UPDATE outbox SET state = 'pending', attempts = 0, next_attempt_at = ?2, updated_at = ?2,
                    first_dial_at = NULL
             WHERE id = ?1 AND state IN ('pending','failed')",
            rusqlite::params![&id[..], now],
        )?;
        Ok(n > 0)
    }

    /// Claim a pending row for sending. True only for the caller that actually
    /// flipped 'pending' -> 'sending', so concurrent drains cannot both deliver
    /// the same row.
    pub fn mark_outbox_sending(&self, id: &[u8; 16]) -> Result<bool> {
        self.mark_outbox_sending_at(id, crate::manifest::now_ms() as i64 / 1000)
    }

    /// The claim with an explicit `now`. The claim does not start the
    /// delivery clock: a claimed row can wait for the session of its peer,
    /// and that wait does not use the time (spec section 15). See
    /// `start_outbox_clock`.
    pub fn mark_outbox_sending_at(&self, id: &[u8; 16], now: i64) -> Result<bool> {
        let n = self.conn().execute(
            "UPDATE outbox SET state = 'sending', updated_at = ?2
             WHERE id = ?1 AND state = 'pending'",
            rusqlite::params![&id[..], now],
        )?;
        Ok(n > 0)
    }

    /// Start the delivery clock of a row (spec section 15). The drain calls
    /// this when the row gets the session of its peer, and when an attempt
    /// fails before it got the session. The statement writes `now` only when
    /// the row has no clock, so a paused row keeps its old clock. Returns the
    /// stored clock, or `None` for an unknown row. A direct send has no row,
    /// and then the statement matches nothing.
    pub fn start_outbox_clock(&self, id: &[u8; 16], now: i64) -> Result<Option<i64>> {
        let v = self
            .conn()
            .query_row(
                "UPDATE outbox SET first_dial_at = COALESCE(first_dial_at, ?2)
                 WHERE id = ?1 RETURNING first_dial_at",
                rusqlite::params![&id[..], now],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()?;
        Ok(v.flatten())
    }

    /// Wait for another attempt. True only for the caller that actually
    /// moved the row; see `mark_outbox_awaiting_ack`.
    pub fn mark_outbox_failed(&self, id: &[u8; 16], now: i64, jitter: u64) -> Result<bool> {
        let next = now + backoff_delay_with(jitter);
        // Guards the "sending -> failed" edge: a settle from a drain that lost
        // the claim (row since canceled or re-armed) must not re-pend the row.
        let n = self.conn().execute(
            "UPDATE outbox SET state = 'pending', attempts = attempts + 1, next_attempt_at = ?2, updated_at = ?3
             WHERE id = ?1 AND state = 'sending'",
            rusqlite::params![&id[..], next, now],
        )?;
        Ok(n > 0)
    }

    /// True only for the caller that actually moved the row; see
    /// `mark_outbox_awaiting_ack`.
    pub fn mark_outbox_done(&self, id: &[u8; 16]) -> Result<bool> {
        let n = self.conn().execute(
            // Guards the "awaiting_ack -> done" edge, same race as above.
            "UPDATE outbox SET state = 'done', updated_at = ?2
             WHERE id = ?1 AND state = 'awaiting_ack'",
            rusqlite::params![&id[..], crate::manifest::now_ms() as i64 / 1000],
        )?;
        Ok(n > 0)
    }

    /// Crash recovery: any outbox row left mid-flight becomes pending again.
    /// awaiting_ack is included now so a row interrupted mid-Ack (once
    /// mark_outbox_awaiting_ack lands) is not permanently invisible.
    pub fn reset_inflight_outbox(&self) -> Result<usize> {
        let n = self.conn().execute(
            "UPDATE outbox SET state = 'pending' WHERE state IN ('sending','awaiting_ack')",
            [],
        )?;
        Ok(n)
    }
}

/// Shared row mapping for `due_outbox` and `get_outbox` (R-T10-4: one copy).
fn row_to_outbox(r: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxRow> {
    let id: Vec<u8> = r.get(0)?;
    let pid: Vec<u8> = r.get(1)?;
    let peer: Vec<u8> = r.get(2)?;
    let a = |v: Vec<u8>| -> rusqlite::Result<[u8; 16]> {
        v.try_into().map_err(|_| rusqlite::Error::InvalidQuery)
    };
    Ok(OutboxRow {
        id: a(id)?,
        payload_id: a(pid)?,
        peer_device_id: a(peer)?,
        manifest: r.get(3)?,
        total_bytes: r.get::<_, i64>(4)? as u64,
        attempts: r.get::<_, i64>(5)? as u32,
        next_attempt_at: r.get(6)?,
        state: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        first_dial_at: r.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row() -> OutboxRow {
        OutboxRow {
            id: [1u8; 16],
            payload_id: [2u8; 16],
            peer_device_id: [3u8; 16],
            manifest: vec![9],
            total_bytes: 100,
            attempts: 0,
            next_attempt_at: 0,
            state: "pending".into(),
            created_at: 0,
            updated_at: 0,
            first_dial_at: None,
        }
    }

    // F5 and item B: a cancel claims a pending, sending, or failed row with
    // one guarded UPDATE. Only one caller claims it. A row in awaiting_ack or
    // done is not claimed, so its staged files stay.
    #[test]
    fn cancel_outbox_claims_a_pending_sending_or_failed_row_once() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        for (id, state) in [
            (1u8, "pending"),
            (2, "sending"),
            (3, "failed"),
            (4, "awaiting_ack"),
            (5, "done"),
        ] {
            let mut r = row_for(id, 7);
            r.state = state.into();
            db.enqueue_outbox(&r).unwrap();
            let claimed = db.cancel_outbox(&r.id).unwrap();
            let want = matches!(state, "pending" | "sending" | "failed");
            assert_eq!(claimed, want, "state {state}");
            assert!(
                !db.cancel_outbox(&r.id).unwrap(),
                "only one caller claims the row ({state})"
            );
            let after = db.get_outbox(&r.id).unwrap().unwrap().state;
            assert_eq!(after, if want { "canceled" } else { state });
            if want {
                assert!(
                    !db.retry_outbox_now(&r.id).unwrap(),
                    "a canceled row is not re-armed ({state})"
                );
            }
        }
        assert!(db.due_outbox(i64::MAX).unwrap().is_empty());
        assert_eq!(db.wake_outbox_for_peer(&[7u8; 16], i64::MAX).unwrap(), 0);
        assert_eq!(db.count_outbox_for_peer(&[7u8; 16]).unwrap(), 0);
    }

    #[test]
    fn live_outbox_payload_ids_skips_canceled_rows() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        db.enqueue_outbox(&row_for(2, 7)).unwrap();
        assert!(db.cancel_outbox(&[2u8; 16]).unwrap());
        assert_eq!(db.live_outbox_payload_ids().unwrap(), vec![[1u8; 16]]);
    }

    #[test]
    fn live_outbox_payload_ids_skips_delivered_rows() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let mut live = row();
        live.state = "failed".into();
        db.enqueue_outbox(&live).unwrap();
        let mut done = row_for(9, 3);
        done.payload_id = [8u8; 16];
        done.state = "done".into();
        db.enqueue_outbox(&done).unwrap();
        assert_eq!(db.live_outbox_payload_ids().unwrap(), vec![[2u8; 16]]);
    }

    #[test]
    fn due_outbox_respects_next_attempt() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row()).unwrap();
        assert_eq!(
            db.due_outbox(100).unwrap().len(),
            1,
            "newly queued is immediately due"
        );

        // First failure at now=100: backoff_delay_with(0) = 2, so
        // next_attempt_at = 102.
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        db.mark_outbox_failed(&[1u8; 16], 100, 0).unwrap();
        assert_eq!(
            db.due_outbox(100).unwrap().len(),
            0,
            "not due before backoff elapses"
        );
        assert_eq!(db.due_outbox(101).unwrap().len(), 0);
        assert_eq!(
            db.due_outbox(102).unwrap().len(),
            1,
            "due once backoff elapses"
        );
        assert_eq!(db.due_outbox(999).unwrap().len(), 1);
    }

    // Spec section 2: every retry waits 2 s plus a jitter of 0 s or 1 s. The
    // attempt count does not change the wait. A huge jitter must not overflow.
    #[test]
    fn wait_is_two_seconds_for_every_attempt() {
        assert_eq!(RETRY_WAIT_SECS, 2);
        assert_eq!(backoff_delay_with(0), 2);
        assert_eq!(backoff_delay_with(1), 3);
        assert_eq!(backoff_delay_with(2), 2);
        assert_eq!(backoff_delay_with(u64::MAX), 3);
        assert_eq!(backoff_delay_with(1 << 63), 2);
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row()).unwrap();
        for attempt in 1..=120u32 {
            assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
            assert!(db.mark_outbox_failed(&[1u8; 16], 1_000, u64::MAX).unwrap());
            let r = db.get_outbox(&[1u8; 16]).unwrap().unwrap();
            assert_eq!(r.attempts, attempt);
            assert_eq!(r.next_attempt_at, 1_003, "attempt {attempt}");
        }
    }

    #[test]
    fn done_outbox_is_not_due() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row()).unwrap();
        // I-B: 'done' is only reachable from 'awaiting_ack', so walk the states
        // the drain actually walks instead of short-cutting pending -> done.
        db.mark_outbox_sending(&[1u8; 16]).unwrap();
        db.mark_outbox_awaiting_ack(&[1u8; 16]).unwrap();
        db.mark_outbox_done(&[1u8; 16]).unwrap();
        assert!(db.due_outbox(i64::MAX).unwrap().is_empty());
    }

    #[test]
    fn claim_sending_is_won_once() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row()).unwrap();
        assert!(
            db.mark_outbox_sending(&[1u8; 16]).unwrap(),
            "first claim wins"
        );
        assert!(
            !db.mark_outbox_sending(&[1u8; 16]).unwrap(),
            "second claim on an already-sending row must lose"
        );
    }

    #[test]
    fn peer_online_drains_only_that_peers_due_rows() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        db.enqueue_outbox(&row_for(2, 8)).unwrap();
        assert_eq!(db.due_outbox(i64::MAX).unwrap().len(), 2);
        let for_seven = db.due_outbox_for_peer(&[7u8; 16], i64::MAX).unwrap();
        assert_eq!(for_seven.len(), 1);
        assert_eq!(for_seven[0].id, [1u8; 16]);
    }

    #[test]
    fn manual_retry_resets_backoff_and_attempts() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        // The real state machine only backs a row off from 'sending'.
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        db.mark_outbox_failed(&[1u8; 16], 0, 0).unwrap();
        assert!(db.due_outbox(0).unwrap().is_empty());
        assert!(db.retry_outbox_now(&[1u8; 16]).unwrap());
        // retry_outbox_now stamps the REAL clock, so the row is due only at a
        // now after that instant.
        let due = db.due_outbox(i64::MAX).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].attempts, 0);
    }

    #[test]
    fn cancellation_removes_a_queued_row() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        db.delete_outbox(&[1u8; 16]).unwrap();
        assert!(db.due_outbox(i64::MAX).unwrap().is_empty());
        assert!(db.list_outbox_for_peer(&[7u8; 16]).unwrap().is_empty());
    }

    fn backed_off(id: u8, peer: u8, attempts: u32, updated_at: i64) -> OutboxRow {
        let mut r = row_for(id, peer);
        r.attempts = attempts;
        r.next_attempt_at = 600;
        r.updated_at = updated_at;
        r
    }

    #[test]
    fn wake_makes_a_backed_off_row_due() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&backed_off(1, 3, 5, 7)).unwrap();
        assert!(db.due_outbox_for_peer(&[3u8; 16], 100).unwrap().is_empty());
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 100).unwrap(), 1);
        let due = db.due_outbox_for_peer(&[3u8; 16], 100).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].attempts, 5);
        assert_eq!(due[0].updated_at, 7);
    }

    #[test]
    fn wake_leaves_other_states_alone() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        for id in 1..=4u8 {
            db.enqueue_outbox(&row_for(id, 3)).unwrap();
        }
        // 1: sending. 2: awaiting_ack. 3: done. 4: terminal failed.
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        for id in [2u8, 3] {
            assert!(db.mark_outbox_sending(&[id; 16]).unwrap());
            assert!(db.mark_outbox_awaiting_ack(&[id; 16]).unwrap());
        }
        assert!(db.mark_outbox_done(&[3u8; 16]).unwrap());
        assert!(db.mark_outbox_terminal_failed(&[4u8; 16], "test").unwrap());
        // The state walk stamps the real clock. Push the fields back.
        db.conn()
            .execute(
                "UPDATE outbox SET next_attempt_at = 600, updated_at = 0",
                [],
            )
            .unwrap();
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 100).unwrap(), 0);
        for r in db.list_outbox_for_peer(&[3u8; 16]).unwrap() {
            assert_eq!(r.next_attempt_at, 600, "state {}", r.state);
        }
    }

    #[test]
    fn wake_touches_only_the_named_peer() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&backed_off(1, 3, 0, 0)).unwrap();
        db.enqueue_outbox(&backed_off(2, 4, 0, 0)).unwrap();
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 100).unwrap(), 1);
        let other = db.get_outbox(&[2u8; 16]).unwrap().unwrap();
        assert_eq!(other.next_attempt_at, 600);
    }

    #[test]
    fn wake_skips_a_row_tried_less_than_30_s_ago() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&backed_off(1, 3, 1, 90)).unwrap();
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 100).unwrap(), 0);
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 120).unwrap(), 1);
    }

    fn row_for(id: u8, peer: u8) -> OutboxRow {
        OutboxRow {
            id: [id; 16],
            payload_id: [id; 16],
            peer_device_id: [peer; 16],
            manifest: vec![1],
            total_bytes: 1,
            attempts: 0,
            next_attempt_at: 0,
            state: "pending".into(),
            created_at: 0,
            updated_at: 0,
            first_dial_at: None,
        }
    }

    // ------------------------------------- Task 4b: the first dial clock ---
    // Spec section 15. The 30 minute clock starts when the row gets the
    // session (`start_outbox_clock`), not at the claim. A row that waits for
    // the session does not use the time.

    fn first_dial(db: &Db, id: u8) -> Option<i64> {
        db.get_outbox(&[id; 16]).unwrap().unwrap().first_dial_at
    }

    #[test]
    fn claim_does_not_set_first_dial_at() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        assert_eq!(first_dial(&db, 1), None, "a queued row has no first dial");
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 1_000).unwrap());
        assert_eq!(
            first_dial(&db, 1),
            None,
            "the claim does not start the clock"
        );
        assert!(db.mark_outbox_failed(&[1u8; 16], 1_001, 0).unwrap());
        assert!(db.mark_outbox_sending(&[1u8; 16]).unwrap());
        assert_eq!(first_dial(&db, 1), None, "a later claim does not start it");
    }

    #[test]
    fn start_outbox_clock_sets_first_dial_at_once() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 900).unwrap());
        assert_eq!(
            db.start_outbox_clock(&[1u8; 16], 1_000).unwrap(),
            Some(1_000)
        );
        assert_eq!(first_dial(&db, 1), Some(1_000));
        // A retry gets the session again. The clock does not move.
        assert!(db.mark_outbox_failed(&[1u8; 16], 1_001, 0).unwrap());
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 1_003).unwrap());
        assert_eq!(
            db.start_outbox_clock(&[1u8; 16], 1_003).unwrap(),
            Some(1_000)
        );
        assert_eq!(first_dial(&db, 1), Some(1_000), "a later session keeps it");
        // A crash leaves the row in flight. The start-up reset keeps the clock.
        assert_eq!(db.reset_inflight_outbox().unwrap(), 1);
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 5_000).unwrap());
        assert_eq!(
            db.start_outbox_clock(&[1u8; 16], 5_000).unwrap(),
            Some(1_000)
        );
        assert_eq!(first_dial(&db, 1), Some(1_000), "a restart keeps it");
        // An unknown row has no clock, and the call writes nothing.
        assert_eq!(db.start_outbox_clock(&[2u8; 16], 5_000).unwrap(), None);
    }

    #[test]
    fn two_drains_do_not_race_on_first_dial_at() {
        let db = std::sync::Arc::new(Db::open_in_memory().unwrap());
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        // Eight drains read the same due row and claim it at the same time.
        // Only one claim wins. No claim writes a clock.
        let handles: Vec<_> = (0..8i64)
            .map(|k| {
                let db = db.clone();
                std::thread::spawn(move || {
                    let now = 1_000 + k;
                    (now, db.mark_outbox_sending_at(&[1u8; 16], now).unwrap())
                })
            })
            .collect();
        let results: Vec<(i64, bool)> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let winners: Vec<i64> = results.iter().filter(|r| r.1).map(|r| r.0).collect();
        assert_eq!(winners.len(), 1, "one claim wins: {results:?}");
        assert_eq!(first_dial(&db, 1), None);
        // Eight clock starts with a different `now` each. The first write
        // wins, and every caller reads back the same stored value.
        let handles: Vec<_> = (0..8i64)
            .map(|k| {
                let db = db.clone();
                std::thread::spawn(move || db.start_outbox_clock(&[1u8; 16], 2_000 + k).unwrap())
            })
            .collect();
        let seen: Vec<Option<i64>> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let stored = first_dial(&db, 1);
        assert!(stored.is_some_and(|t| (2_000..2_008).contains(&t)));
        assert!(seen.iter().all(|s| *s == stored), "{seen:?} vs {stored:?}");
    }

    #[test]
    fn user_retry_clears_first_dial_at() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 1_000).unwrap());
        assert_eq!(
            db.start_outbox_clock(&[1u8; 16], 1_000).unwrap(),
            Some(1_000)
        );
        assert!(db.mark_outbox_terminal_failed(&[1u8; 16], "test").unwrap());
        assert!(db.retry_outbox_now(&[1u8; 16]).unwrap());
        assert_eq!(first_dial(&db, 1), None, "a user Retry restarts the clock");
        assert!(db.mark_outbox_sending_at(&[1u8; 16], 9_000).unwrap());
        assert_eq!(
            db.start_outbox_clock(&[1u8; 16], 9_000).unwrap(),
            Some(9_000)
        );
        assert_eq!(first_dial(&db, 1), Some(9_000));
    }

    #[test]
    fn wake_does_not_clear_first_dial_at() {
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        let mut r = backed_off(1, 3, 5, 7);
        r.first_dial_at = Some(7);
        db.enqueue_outbox(&r).unwrap();
        assert_eq!(first_dial(&db, 1), Some(7), "the insert keeps the value");
        assert_eq!(db.wake_outbox_for_peer(&[3u8; 16], 100).unwrap(), 1);
        assert_eq!(first_dial(&db, 1), Some(7), "a wake keeps the clock");
    }

    // Spec section 2: the cycle from a failure to the next attempt start is
    // at most `RETRY_CYCLE_TARGET_SECS`. The wait is 2 s, the jitter is at
    // most 1 s, and the worker polls every 1 s.
    #[test]
    fn a_failure_starts_the_next_attempt_within_the_cycle_target() {
        assert_eq!(RETRY_CYCLE_TARGET_SECS, 4);
        let poll = crate::outbox::DrainPolicy::default().poll_interval;
        assert_eq!(poll, std::time::Duration::from_secs(1));
        let db = Db::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.enqueue_outbox(&row_for(1, 7)).unwrap();
        for jitter in [0, 1, 2, u64::MAX] {
            assert!(db.mark_outbox_sending_at(&[1u8; 16], 1_000).unwrap());
            assert!(db.mark_outbox_failed(&[1u8; 16], 1_000, jitter).unwrap());
            let next = db.get_outbox(&[1u8; 16]).unwrap().unwrap().next_attempt_at;
            assert!(next <= 1_000 + 3, "jitter {jitter}: next {next}");
            assert!(
                next - 1_000 + poll.as_secs() as i64 <= RETRY_CYCLE_TARGET_SECS,
                "jitter {jitter}"
            );
        }
    }
}
