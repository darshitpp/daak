import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import type { DaakEvent, DeviceInfo } from '@daak/core';
import { useEngine } from '../EngineContext';
import { DeviceCard } from '../components/DeviceCard';
import { whenLabel } from '../components/Bubble';
import { Avatar, Btn, Empty, Note, Section, Status, byPresence } from '../components/ds';
import { useSelfPresence } from '../state/selfPresence';
import { useDevices, useDevicesLoad } from '../state/store';
import { ui } from '../theme';

// Events that change a row line, its time, or a queue count. The device list
// and the status words come from the live store (`useDevices`).
const REFRESH_ON: ReadonlySet<DaakEvent['type']> = new Set<DaakEvent['type']>([
  // A new send or receive changes the row line and its time.
  'transfer.done',
  'transfer.item',
  'inbox.received',
]);

// Item events arrive as many events in a burst. One read after the burst
// is enough, so the refresh waits this long.
const REFRESH_DEBOUNCE_MS = 300;

// A steady stream of events keeps clearing the debounce timer. The refresh
// must still run, so it goes at most this long after the first event of a burst.
const REFRESH_MAX_WAIT_MS = 2000;

/** The design `contact-last` and `contact-when` of one device row. */
type RowFacts = { lastItem: string; when: string };

/** The first line of a text item. The row shows one line only. A CRLF ends the line. */
function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0];
}

function shareText(s: { fileCount: number; hasText: boolean }): string {
  const files = s.fileCount === 0 ? '' : s.fileCount === 1 ? '1 file' : s.fileCount + ' files';
  const note = s.hasText ? 'a note' : '';
  const what = files !== '' && note !== '' ? files + ' and ' + note : files + note;
  return what + (s.fileCount + (s.hasText ? 1 : 0) > 1 ? ' are' : ' is') + ' ready. Tap a device to send them.';
}

/**
 * The Devices tab (design: `devices`). A paired device opens its thread, also
 * when it is offline, because the engine queues the send. Nothing on this
 * screen sends. Unpair is in Settings.
 */
export function DashboardScreen({ onOpenThread, onPair, onCheckConnection, pendingShare, onCancelShare }: {
  onOpenThread?: (d: DeviceInfo) => void;
  onPair?: () => void;
  /** The "A device you paired isn't showing?" link. The host owns the check. */
  onCheckConnection?: () => void;
  pendingShare?: { fileCount: number; hasText: boolean } | null;
  /** Shows Cancel on the pending share row. */
  onCancelShare?: () => void;
} = {}) {
  const engine = useEngine();
  const devices = useDevices();
  const { error } = useDevicesLoad();
  const [selfName, setSelfName] = useState('This device');
  const [queueDepth, setQueueDepth] = useState<Record<string, number>>({});
  const [rows, setRows] = useState<Record<string, RowFacts>>({});
  // The value the user chose in Settings (design: `#this-device-status`).
  const self = useSelfPresence();

  // Only the newest refresh may write state. `alive` stops a write after
  // unmount. `timer` holds the pending debounce.
  const generation = useRef(0);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The start of the current event burst. The max wait counts from here.
  const burstAt = useRef<number | null>(null);

  // The paired ids as one key. A new pairing or an unpair reads the rows again.
  // A status change does not.
  const pairedKey = devices.filter((d) => d.paired === true).map((d) => d.deviceId).sort().join(',');
  const pairedIds = useMemo(() => (pairedKey === '' ? [] : pairedKey.split(',')), [pairedKey]);

  const refresh = useCallback(() => {
    const gen = ++generation.current;
    const stale = () => gen !== generation.current || !alive.current;
    // Design renderDevices: each paired row shows the newest item and its
    // time. One limit-1 read for each paired device. The page is bounded,
    // so the cost is one small read for each paired device on each load.
    void Promise.all(
      pairedIds.map((id) =>
        engine.listThread(id, { limit: 1 }).then(
          (page) => {
            const last = page.items[page.items.length - 1];
            const facts: RowFacts =
              last === undefined
                ? { lastItem: 'No items yet', when: '' }
                : // The design shows the file name. A text item has no
                  // name, so the row shows the first line of the text. An
                  // empty name and an empty text show "No items yet".
                  { lastItem: last.name || firstLine(last.text ?? '') || 'No items yet', when: whenLabel(last.at) };
            return [id, facts] as const;
          },
          // A failed read returns null. The caller then keeps the row's
          // previous line and time, and the row stays visible.
          () => null,
        ),
      ),
    ).then((read) => {
      if (stale()) return;
      // Start from the last answer, so a row whose read rejected keeps
      // its previous line and time. Drop a device that left the paired list,
      // so a re-paired device does not show an old line.
      setRows((prev) => {
        const next: Record<string, RowFacts> = {};
        for (const id of pairedIds) if (prev[id] !== undefined) next[id] = prev[id];
        for (const row of read) if (row !== null) next[row[0]] = row[1];
        return next;
      });
    });
    // The queue count survives a relaunch only in the database. Count the
    // queued outbound transfers for each peer. A failed read keeps the old counts.
    void engine.listTransfers({ state: 'queued' }).then(
      (rows) => {
        if (stale()) return;
        const counts: Record<string, number> = {};
        for (const t of rows) if (t.direction === 'out' && t.state === 'queued') counts[t.peerDeviceId] = (counts[t.peerDeviceId] ?? 0) + 1;
        setQueueDepth(counts);
      },
      () => {},
    );
  }, [engine, pairedIds]);

  // An unpaired device must lose its row line at once, not after a read.
  useEffect(() => {
    setRows((prev) => {
      const gone = Object.keys(prev).filter((id) => !pairedIds.includes(id));
      if (gone.length === 0) return prev;
      const next = { ...prev };
      for (const id of gone) delete next[id];
      return next;
    });
    refresh();
  }, [pairedIds, refresh]);

  const scheduleRefresh = useCallback(() => {
    const now = Date.now();
    if (burstAt.current === null) burstAt.current = now;
    if (timer.current !== null) clearTimeout(timer.current);
    // The debounce wins while the burst is short. The max wait wins while a
    // steady stream keeps clearing the timer.
    const left = REFRESH_MAX_WAIT_MS - (now - burstAt.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      burstAt.current = null;
      refresh();
    }, Math.max(0, Math.min(REFRESH_DEBOUNCE_MS, left)));
  }, [refresh]);

  // The newest `scheduleRefresh` for the one subscription below.
  const scheduleRef = useRef(scheduleRefresh);
  scheduleRef.current = scheduleRefresh;

  useEffect(() => {
    alive.current = true;
    // The engine can reject selfProfile right after an app update. Try again
    // up to 5 times, 1 s apart. The warning has the error kind and no name.
    let retry: ReturnType<typeof setTimeout> | null = null;
    const readName = (tries: number) => {
      engine.selfProfile().then(
        (p) => { if (alive.current) setSelfName(p.name); },
        (e: unknown) => {
          if (!alive.current) return;
          if (tries >= 5) {
            console.warn('daak: device name read failed:', e instanceof Error ? e.name : typeof e);
            return;
          }
          retry = setTimeout(() => readName(tries + 1), 1000);
        },
      );
    };
    readName(1);
    const off = engine.on((e) => {
      if (e.type === 'outbox.queued') setQueueDepth((q) => ({ ...q, [e.deviceId]: e.queued }));
      if (REFRESH_ON.has(e.type)) scheduleRef.current();
    });
    return () => {
      alive.current = false;
      if (retry !== null) clearTimeout(retry);
      if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; }
      burstAt.current = null;
      off();
    };
  }, [engine]);

  const paired = devices.filter((d) => d.paired === true).sort(byPresence);
  const nearby = devices.filter((d) => d.paired !== true);

  return (
    <View style={ui.screen}>
      <View style={ui.appbar}>
        <Text style={ui.appbarTitle} accessibilityRole="header">Devices</Text>
      </View>
      <ScrollView contentContainerStyle={ui.pad}>
        <Text style={ui.lead}>
          Everything on your Wi-Fi. Tap a device you've paired with to open your conversation, or pair a new one.
        </Text>
        {pendingShare ? (
          <View>
            <Note tone="ok" title="Pick a device for what you shared" body={shareText(pendingShare)} testID="pending-share" />
            {onCancelShare ? <Btn variant="quiet" testID="cancel-share" label="Cancel" onPress={onCancelShare} /> : null}
          </View>
        ) : null}
        {error ? <Note tone="err" title="No device list" body={error} testID="devices-error" /> : null}

        <Section title="This device">
          <View style={ui.listRow}>
            <Avatar letter={selfName} />
            <View style={ui.fill}>
              <Text style={ui.rowTitle} numberOfLines={1}>{selfName}</Text>
              <View testID="this-device-status">
                {self === 'online' ? <Status tone="ok" label="On this network" /> : <Status tone="warn" label="Away" />}
              </View>
            </View>
          </View>
        </Section>

        <Section title="Your devices">
          {paired.length === 0 ? (
            <Empty
              title="No paired devices yet"
              body="Pair a device on your Wi-Fi and it will show up here."
              action={onPair ? <Btn label="Pair a device" onPress={onPair} testID="pair-a-device-empty" /> : undefined}
            />
          ) : (
            <View style={ui.list}>
              {paired.map((d) => (
                <DeviceCard
                  key={d.deviceId}
                  device={d}
                  queued={queueDepth[d.deviceId] ?? 0}
                  lastItem={rows[d.deviceId]?.lastItem}
                  when={rows[d.deviceId]?.when}
                  onOpen={onOpenThread}
                />
              ))}
            </View>
          )}
        </Section>

        {nearby.length > 0 ? (
          <Section title="Nearby, not paired yet" testID="nearby-section">
            <View style={ui.list}>
              {nearby.map((d) => (
                <DeviceCard key={d.deviceId} device={d} onPair={onPair} />
              ))}
            </View>
          </Section>
        ) : null}

        {onPair ? <Btn label="Pair a new device" variant="primary" block onPress={onPair} testID="pair-a-device" /> : null}
        {onCheckConnection ? (
          <Btn
            variant="quiet"
            block
            label="A device you paired isn't showing? See what to check"
            testID="devices-check-connection"
            onPress={onCheckConnection}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

