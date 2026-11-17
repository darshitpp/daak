import React, { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { DaakEngine, DaakEvent, DeviceInfo, InboxEntry } from '@daak/core';

export type AppMode = 'popover' | 'dashboard';

export interface TransferRow {
  transferId: string;
  bytesDone: number;
  bytesTotal: number;
  state: 'active' | 'done' | 'failed';
  error?: string;
}

export interface UiState {
  devices: DeviceInfo[];
  transfers: TransferRow[];
  inbox: InboxEntry[];
  /** Unsent outbox count per peer device id, for the "N queued" badge. */
  queueDepth: Record<string, number>;
  /**
   * Peers currently announcing a protocol version this build refuses.
   *
   * A LIST, not a single slot, because two out-of-step devices are two separate
   * facts and a "latest event wins" store would hide the first. The engine
   * re-announces on a timer, so the same peer re-fires; the entry is REPLACED
   * by device id rather than appended, or the screen would list one phone three
   * times. Nothing REMOVES an entry here: a peer that updates or leaves stops
   * announcing, but "stopped announcing" is not an event the engine sends, and
   * inventing a removal would be guessing. The host re-reads devices() and
   * drops the peer from this list when the peer is genuinely gone -- see
   * apps/mobile/src/App.tsx.
   */
  incompatible: IncompatiblePeer[];
}

export interface IncompatiblePeer {
  peerDeviceId: string;
  peerName: string;
  peerVersion: number;
  ourVersion: number;
}

export const initialUiState: UiState = {
  devices: [],
  transfers: [],
  inbox: [],
  incompatible: [],
  queueDepth: {},
};

/**
 * Not a DaakEvent: the engine never emits it, so it is the store's own input.
 * `device.discovered` is first-ever-only (engine.rs gates it on an `is_new`
 * map with no remover), so on the daemon path a peer that was already on the
 * LAN never fires one. `engine.devices()` is the only complete source, and it
 * arrives as this action instead of a new wire variant.
 */
export type UiAction = DaakEvent | { type: 'devices.loaded'; devices: DeviceInfo[] };

const sameDevices = (a: DeviceInfo[], b: DeviceInfo[]): boolean =>
  a.length === b.length && a.every((d, i) => d === b[i]);

/**
 * Apply an on-network event to one device. Only a device that already has a
 * presence (a paired one) gets a new presence: an unpaired device has none,
 * and that must stay so. A declared away survives an online event, and a
 * stale offline never does.
 */
const withLiveness = (d: DeviceInfo, state: 'online' | 'offline'): DeviceInfo => {
  const online = state === 'online';
  if (d.presence === undefined) return { ...d, online };
  return { ...d, online, presence: online ? (d.presence === 'away' ? 'away' : 'online') : 'offline' };
};

/**
 * A discovery event carries neither paired nor presence on either engine
 * path, and an announce is not a beacon. So a device the store already knows as
 * paired keeps its paired, presence, and online, and takes only the new
 * name and address.
 */
const mergeDiscovered = (was: DeviceInfo | undefined, next: DeviceInfo): DeviceInfo => {
  if (was?.presence === undefined || next.paired === false || next.presence !== undefined) return next;
  return { ...next, paired: was.paired, presence: was.presence, online: was.online };
};

export function reduceUiState(state: UiState, event: UiAction): UiState {
  switch (event.type) {
    case 'device.discovered': {
      const was = state.devices.find((d) => d.deviceId === event.device.deviceId);
      const rest = state.devices.filter((d) => d.deviceId !== event.device.deviceId);
      return { ...state, devices: [...rest, mergeDiscovered(was, event.device)] };
    }
    case 'device.state':
      return {
        ...state,
        devices: state.devices.map((d) =>
          d.deviceId === event.deviceId ? withLiveness(d, event.state) : d,
        ),
      };
    case 'device.presence':
      return {
        ...state,
        devices: state.devices.map((d) =>
          d.deviceId === event.deviceId ? { ...d, online: true, presence: event.presence } : d,
        ),
      };
    // The pairing is gone. The device may still be on the LAN, but it is not
    // paired and has no presence. Online stays: the engine sends its own
    // device.state for the peer. The next devices.loaded snapshot lists the
    // peer as unpaired, and the merge there copies only online, never
    // presence.
    case 'pairing.revoked':
      return {
        ...state,
        devices: state.devices.map((d) => {
          if (d.deviceId !== event.deviceId) return d;
          const next = { ...d, paired: false };
          delete next.presence;
          return next;
        }),
      };
    case 'outbox.queued':
      return {
        ...state,
        queueDepth: { ...state.queueDepth, [event.deviceId]: event.queued },
      };
    case 'devices.loaded': {
      // F2/R2: a MERGE, not a replace, and not a plain union. The snapshot has
      // no `online` key -- no engine can put one there -- and discovery inserts
      // into the SAME map devices() drains, so an already-discovered device is
      // ALWAYS in the snapshot. Taking the snapshot's copy verbatim stripped
      // the liveness the event had just set. So: the snapshot owns every field
      // it actually carries, and `online` is carried over from the previous
      // entry ONLY when the snapshot omits it. Never invented -- the sole source
      // of a carried value is an `online` an event really set.
      //
      // The append half is still needed: Engine::note_peer seeds the device map
      // from the CLI with no discovery event, so a device can be in the
      // snapshot alone, and a peer that announced can be in state alone.
      const known = new Set(event.devices.map((d) => d.deviceId));
      const previous = new Map(state.devices.map((d) => [d.deviceId, d]));
      const merged = [
        ...event.devices.map((d) => {
          const was = previous.get(d.deviceId);
          return d.online === undefined && was?.online !== undefined ? { ...d, online: was.online } : d;
        }),
        ...state.devices.filter((d) => !known.has(d.deviceId)),
      ];
      // Element IDENTITY: a caller that hands back the very array it was given
      // is a no-op worth skipping; two equal-content arrays are not, and
      // proving they are equal would mean walking every field.
      return sameDevices(state.devices, merged) ? state : { ...state, devices: merged };
    }
    // The engine sends this event at most every 100 ms for each transfer.
    case 'transfer.progress': {
      const existing = state.transfers.find((t) => t.transferId === event.transferId);
      const row: TransferRow = existing
        ? { ...existing, bytesDone: event.bytesDone, bytesTotal: event.bytesTotal, state: 'active' }
        : {
            transferId: event.transferId,
            bytesDone: event.bytesDone,
            bytesTotal: event.bytesTotal,
            state: 'active',
          };
      const rest = state.transfers.filter((t) => t.transferId !== event.transferId);
      return { ...state, transfers: [...rest, row] };
    }
    case 'transfer.done':
      return {
        ...state,
        transfers: state.transfers.map((t) =>
          t.transferId === event.transferId ? { ...t, state: 'done' } : t,
        ),
      };
    case 'transfer.failed':
      return {
        ...state,
        transfers: state.transfers.map((t) =>
          t.transferId === event.transferId ? { ...t, state: 'failed', error: event.error } : t,
        ),
      };
    case 'inbox.received':
      // A repaired folder sends this event again for the same payload. The new
      // entry replaces the old entry in its place.
      return state.inbox.some((e) => e.payloadId === event.payload.payloadId)
        ? { ...state, inbox: state.inbox.map((e) => (e.payloadId === event.payload.payloadId ? event.payload : e)) }
        : { ...state, inbox: [event.payload, ...state.inbox] };
    case 'peer.incompatible': {
      const peer: IncompatiblePeer = {
        peerDeviceId: event.peerDeviceId,
        peerName: event.peerName,
        peerVersion: event.peerVersion,
        ourVersion: event.ourVersion,
      };
      // Re-announcing replaces, so a peer that fires on a timer occupies ONE
      // row rather than growing the list on every tick. The identity check has
      // to come BEFORE the rebuild: filtering first allocates a new array even
      // when the outcome is identical, and returning a fresh object for an
      // event that changed nothing re-renders every subscriber on a timer.
      const existing = state.incompatible.find((p) => p.peerDeviceId === event.peerDeviceId);
      if (
        state.incompatible.length === 1 &&
        existing !== undefined &&
        existing.peerName === peer.peerName &&
        existing.peerVersion === peer.peerVersion &&
        existing.ourVersion === peer.ourVersion
      ) {
        return state;
      }
      const rest = state.incompatible.filter((p) => p.peerDeviceId !== event.peerDeviceId);
      return { ...state, incompatible: [peer, ...rest] };
    }
    // `transfer.item`, `pairing.sas`, and `pairing.done` carry nothing this store renders, and an
    // event type added to DaakEvent later must not throw here.
    default:
      return state;
  }
}

/**
 * The status word of a device. `device.state` says whether a path exists, and
 * it wins: a device with `online` false shows offline whatever its presence
 * says. A device with no presence (an unpaired one) that is not discovered
 * shows offline. Otherwise the presence shows, or online for an unpaired
 * device on the LAN.
 */
export function deviceStatus(d: Pick<DeviceInfo, 'online' | 'presence'>): 'online' | 'away' | 'offline' {
  if (d.online === false || d.presence === 'offline') return 'offline';
  if (d.presence === undefined) return d.online === true ? 'online' : 'offline';
  return d.presence;
}

interface LiveDevices {
  devices: DeviceInfo[];
  /** True after the first `engine.devices()` answer. */
  loaded: boolean;
  /** The message of the newest `engine.devices()` rejection. Empty after a success. */
  error: string;
}

const LiveCtx = createContext<LiveDevices | null>(null);

// A rejected read is tried again. The app root mounts the store before the
// engine start ends, and `devices()` rejects until the engine runs. On a first
// launch the start waits for onboarding, which can take minutes. So the
// first READ_FAST_TRIES reads come READ_RETRY_FAST_MS apart. After that, a read
// comes each READ_RETRY_SLOW_MS while the reads reject, with no limit. The
// delays are fixed. A rejected read costs almost nothing.
const READ_RETRY_FAST_MS = 1000;
const READ_RETRY_SLOW_MS = 5000;
const READ_FAST_TRIES = 10;

// These events can change `paired`, which no device event carries.
const REFETCH_ON: ReadonlySet<DaakEvent['type']> = new Set<DaakEvent['type']>(['pairing.done']);

// The device that a device event names. A discovery event adds its device, but
// it carries no `paired`, so a new id also reads the list again.
const deviceIdOf = (e: DaakEvent): string | undefined =>
  e.type === 'device.state' || e.type === 'device.presence'
    ? e.deviceId
    : e.type === 'device.discovered' ? e.device.deviceId : undefined;

/**
 * The one live device list for every screen. It subscribes to the engine
 * once. The first value comes from `engine.devices()`, and the events update
 * it through `reduceUiState`. An event that arrives before the first answer
 * is kept and applied after it. `EngineProvider` mounts this provider, so
 * every screen under the engine sits under it.
 */
export function UiStateProvider({ engine, children }: { engine: DaakEngine; children: React.ReactNode }) {
  const [state, dispatch] = useReducer(reduceUiState, initialUiState);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  // The device ids the store knows. A device event for another id is not
  // applied: the reducer ignores it, and the provider reads the list again.
  const known = useRef<Set<string>>(new Set());
  known.current = new Set(state.devices.map((d) => d.deviceId));

  useEffect(() => {
    let alive = true;
    let first = true;
    let held: DaakEvent[] = [];
    // Only the newest read may write. An older answer that arrives late is stale.
    let generation = 0;
    let reading = false;
    // The rejected reads in a row, and the timer of the next try.
    let failures = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const apply = (e: DaakEvent) => {
      dispatch(e);
      const id = deviceIdOf(e);
      // A device the first read missed (the engine was still starting) is read
      // again. The reducer does not apply a state or presence event for it.
      if (REFETCH_ON.has(e.type) || (id !== undefined && !known.current.has(id) && !reading)) read();
    };
    const settleFirst = () => {
      if (!first) return;
      first = false;
      const events = held;
      held = [];
      events.forEach(apply);
    };
    const read = () => {
      if (retry !== null) { clearTimeout(retry); retry = null; }
      const gen = ++generation;
      reading = true;
      void engine.devices().then(
        (devices) => {
          if (!alive || gen !== generation) return;
          reading = false;
          failures = 0;
          // The next render sets the same ids. A held event checks them now.
          for (const d of devices) known.current.add(d.deviceId);
          dispatch({ type: 'devices.loaded', devices });
          setError('');
          setLoaded(true);
          settleFirst();
        },
        (e: unknown) => {
          if (!alive || gen !== generation) return;
          reading = false;
          setError(e instanceof Error ? e.message : 'the engine did not answer with a device list');
          failures += 1;
          retry = setTimeout(read, failures < READ_FAST_TRIES ? READ_RETRY_FAST_MS : READ_RETRY_SLOW_MS);
          settleFirst();
        },
      );
    };
    read();
    const off = engine.on((e) => {
      if (first) held.push(e);
      else apply(e);
    });
    return () => {
      alive = false;
      if (retry !== null) clearTimeout(retry);
      off();
    };
  }, [engine]);

  const value = useMemo(() => ({ devices: state.devices, loaded, error }), [state.devices, loaded, error]);
  return React.createElement(LiveCtx.Provider, { value }, children);
}

function useLive(): LiveDevices {
  const live = useContext(LiveCtx);
  if (!live) throw new Error('useDevices must be used inside <EngineProvider>');
  return live;
}

/** Every device the engine knows, live. */
export function useDevices(): DeviceInfo[] {
  return useLive().devices;
}

/** One device, live. Undefined before the first read and for an unknown id. */
export function useDevice(id: string): DeviceInfo | undefined {
  return useLive().devices.find((d) => d.deviceId === id);
}

/** Whether the first read answered, and the newest read error. */
export function useDevicesLoad(): { loaded: boolean; error: string } {
  const { loaded, error } = useLive();
  return { loaded, error };
}
