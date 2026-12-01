import React from 'react';
import { Text } from 'react-native';
import { act, render, screen } from '@testing-library/react-native';
import type { DaakEngine, DaakEvent, DeviceInfo } from '@daak/core';
import { EngineProvider } from '../EngineContext';
import { fakeEngine } from '../testing/fakeEngine';
import { ToastProvider } from '../components/Toast';
import { DashboardScreen } from '../screens/DashboardScreen';
import { ThreadScreen } from '../screens/ThreadScreen';
import { deviceStatus, initialUiState, reduceUiState, useDevice, useDevices, useDevicesLoad, type UiAction, type UiState } from './store';

const device = (deviceId: string, name: string) => ({ deviceId, name, addr: '1.2.3.4:40001', online: true });
const entry = (payloadId: string) => ({ payloadId, transferId: 't', peerDeviceId: 'p', kind: 'text' as const, itemCount: 1, summary: 'msg', receivedAt: 0, savedPaths: [] });

describe('incompatible peers', () => {
  const event = {
    type: 'peer.incompatible' as const,
    peerDeviceId: 'aa'.repeat(16),
    peerName: "Darshit's Pixel",
    peerVersion: 5,
    ourVersion: 3,
  };

  // The engine re-announces on a timer, so the same peer fires repeatedly. If
  // each event appended, the update screen would list one phone several times.
  it('keeps one row per peer however often it re-announces', () => {
    const once = reduceUiState(initialUiState, event);
    const twice = reduceUiState(once, event);
    expect(once.incompatible).toHaveLength(1);
    expect(twice.incompatible).toHaveLength(1);
    // An event that changes nothing must return the SAME state object, or the
    // runtime notifies every subscriber on a timer tick.
    expect(twice).toBe(once);
  });

  // Two out-of-step devices are two separate facts; a latest-wins store would
  // hide the first.
  it('lists every out-of-step peer', () => {
    const one = reduceUiState(initialUiState, event);
    const two = reduceUiState(one, { ...event, peerDeviceId: 'bb'.repeat(16), peerName: 'Study Pi' });
    // Newest first, matching the inbox convention: the screen headlines the
    // first entry and lists the rest under "Also out of step".
    expect(two.incompatible.map((p) => p.peerName)).toEqual(['Study Pi', "Darshit's Pixel"]);
  });

  // Both versions are real and both are needed: one number cannot tell "they
  // need updating" from "we are the old one".
  it('keeps both version numbers intact rather than reducing either to its major', () => {
    const state = reduceUiState(initialUiState, { ...event, peerVersion: 1244, ourVersion: 1180 });
    expect(state.incompatible[0]).toMatchObject({ peerVersion: 1244, ourVersion: 1180 });
  });

  it('carries the peer name and id through untouched', () => {
    expect(reduceUiState(initialUiState, event).incompatible[0]).toMatchObject({
      peerName: "Darshit's Pixel",
      peerDeviceId: 'aa'.repeat(16),
    });
  });
});

describe('reduceUiState', () => {
  it('upserts a device without duplicating it', () => {
    const once = reduceUiState(initialUiState, { type: 'device.discovered', device: device('a', 'A') });
    const twice = reduceUiState(once, { type: 'device.discovered', device: device('a', 'A2') });
    expect(twice.devices).toHaveLength(1);
    expect(twice.devices[0].name).toBe('A2');
  });

  it('tracks transfer progress then marks done', () => {
    const p = reduceUiState(initialUiState, {
      type: 'transfer.progress', transferId: 't', bytesDone: 5, bytesTotal: 10,
    });
    expect(p.transfers[0]).toMatchObject({ transferId: 't', bytesDone: 5, state: 'active' });
    const done = reduceUiState(p, { type: 'transfer.done', transferId: 't' });
    expect(done.transfers[0].state).toBe('done');
  });

  it('prepends inbox entries newest-first', () => {
    const s = reduceUiState(
      reduceUiState(initialUiState, { type: 'inbox.received', payload: entry('1') }),
      { type: 'inbox.received', payload: entry('2') },
    );
    expect(s.inbox.map((i) => i.payloadId)).toEqual(['2', '1']);
  });

  // A repaired folder sends inbox.received a second time for the same payload.
  // The second event replaces the entry. It does not add a second copy.
  it('replaces an inbox entry that has the same payload id', () => {
    let s = reduceUiState(initialUiState, { type: 'inbox.received', payload: entry('1') });
    s = reduceUiState(s, { type: 'inbox.received', payload: entry('2') });
    s = reduceUiState(s, { type: 'inbox.received', payload: { ...entry('1'), summary: 'repaired' } });
    expect(s.inbox.map((i) => i.payloadId)).toEqual(['2', '1']);
    expect(s.inbox[1].summary).toBe('repaired');
  });

  // R7: `transfer.item` carries no byte counts and `pairing.*` is not a store
  // concern. The default arm must be a no-op, and must not throw on an event
  // shape this reducer was never compiled against.
  it('leaves state untouched for unhandled event types', () => {
    const s = reduceUiState(initialUiState, {
      type: 'transfer.item', transferId: 't', itemIndex: 0, state: 'receiving',
    });
    expect(s).toBe(initialUiState);
    expect(reduceUiState(s, { type: 'nope' } as never)).toBe(initialUiState);
  });

  // B1/F2: the engine's DeviceFound fires only on FIRST-EVER discovery (the
  // process-wide `is_new` map in engine.rs has no remover), so on the daemon
  // path every peer already on the LAN never emits one. devices() is the only
  // complete source, and it arrives as this internal action -- with no `online`
  // key, because no engine can put one there.
  it('takes the device list the engine hands over', () => {
    const s = reduceUiState(initialUiState, {
      type: 'devices.loaded',
      devices: [device('a', 'A'), device('b', 'B')],
    });
    expect(s.devices.map((d) => d.name)).toEqual(['A', 'B']);
  });

  // F2: the merge keeps what the snapshot does not mention, WITH its liveness.
  // A peer that announced and is not in the snapshot is not dropped, and the
  // online:true that device.discovered set is not stripped -- which is the
  // whole point, because the composer's gate reads exactly that field.
  it('merges the snapshot, keeping devices it does not mention and their liveness', () => {
    const discovered = reduceUiState(initialUiState, {
      type: 'device.discovered',
      device: { deviceId: 'z', name: 'Z', addr: '9.9.9.9:1', online: true },
    });
    const merged = reduceUiState(discovered, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A', addr: '1.2.3.4:40001' }],
    });
    expect(merged.devices.map((d) => d.name)).toEqual(['A', 'Z']);
    expect(merged.devices.find((d) => d.deviceId === 'z')?.online).toBe(true);
    // The snapshot is authoritative for what it DOES mention: name and addr
    // come from it, and it carries no `online`, so none is invented.
    expect(merged.devices.find((d) => d.deviceId === 'a')?.online).toBeUndefined();
  });

  it('does not duplicate a device the snapshot and the state share', () => {
    const discovered = reduceUiState(initialUiState, {
      type: 'device.discovered',
      device: { deviceId: 'a', name: 'A-old', addr: '1.1.1.1:1', online: true },
    });
    const merged = reduceUiState(discovered, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A-new', addr: '2.2.2.2:2' }],
    });
    expect(merged.devices).toHaveLength(1);
    expect(merged.devices[0].name).toBe('A-new');
    // The snapshot carries no `online` (no engine can put one there), so the
    // merge must carry the discovered liveness over rather than strip it.
    expect(merged.devices[0].online).toBe(true);
  });

  // R2: the DOMINANT path. Discovery inserts into the SAME map that
  // Engine::devices() drains, so a device that arrived via device.discovered is
  // ALWAYS in the snapshot -- and the snapshot has no `online` key. Taking the
  // snapshot's copy verbatim stripped the liveness the event had just set.
  it('keeps discovered liveness for a device the snapshot also contains', () => {
    const discovered = reduceUiState(initialUiState, {
      type: 'device.discovered',
      device: { deviceId: 'a', name: 'A', addr: '1.2.3.4:40001', online: true },
    });
    const merged = reduceUiState(discovered, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A', addr: '5.6.7.8:2' }],
    });
    expect(merged.devices).toHaveLength(1);
    expect(merged.devices[0].online).toBe(true);
    // The snapshot still owns everything else.
    expect(merged.devices[0].addr).toBe('5.6.7.8:2');
  });

  // Never invent liveness: an `online` the engine actually set wins over the
  // snapshot, including a negative one.
  it('lets the snapshot speak when it DOES carry online', () => {
    const discovered = reduceUiState(initialUiState, {
      type: 'device.discovered',
      device: { deviceId: 'a', name: 'A', addr: '1.2.3.4:40001', online: true },
    });
    const merged = reduceUiState(discovered, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A', addr: '1.2.3.4:40001', online: false }],
    });
    expect(merged.devices[0].online).toBe(false);
  });

  it('keeps a device the snapshot omits (note_peer seeds the map with no event)', () => {
    const discovered = reduceUiState(initialUiState, {
      type: 'device.discovered',
      device: { deviceId: 'z', name: 'Z', addr: '9.9.9.9:1', online: true },
    });
    const merged = reduceUiState(discovered, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A', addr: '1.2.3.4:40001' }],
    });
    expect(merged.devices.map((d) => d.name)).toEqual(['A', 'Z']);
    expect(merged.devices[1].online).toBe(true);
  });

  // F2/F3: the honest answer to "what should a repeat prime with an equal-
  // content snapshot do?" -- a NEW state object. sameDevices compares element
  // IDENTITY, and a second devices() is a fresh array of fresh entries, so the
  // reducer cannot prove the content matches without walking every field of
  // every device. Proving it would cost more than the one redundant notify it
  // saves, and prime() runs once after start(). Asserted here so the ceiling is
  // pinned rather than implied.
  it('rebuilds the state when a second distinct-but-equal snapshot arrives', () => {
    const one: UiAction = { type: 'devices.loaded', devices: [device('a', 'A')] };
    const two: UiAction = { type: 'devices.loaded', devices: [device('a', 'A')] };
    const once = reduceUiState(initialUiState, one);
    const twice = reduceUiState(once, two);
    expect(twice).not.toBe(once);
    expect(twice).toEqual(once);
  });

  it('keeps identity when the same array object is loaded twice', () => {
    const devices = [device('a', 'A')];
    const once = reduceUiState(initialUiState, { type: 'devices.loaded', devices });
    expect(reduceUiState(once, { type: 'devices.loaded', devices })).toBe(once);
  });
});

describe('device presence', () => {
  type Presence = 'online' | 'away' | 'offline';
  const paired = (presence: Presence) => ({
    deviceId: 'a',
    name: 'A',
    addr: '1.2.3.4:40001',
    paired: true,
    presence,
    online: presence !== 'offline',
  });
  const stateOf = (d: ReturnType<typeof paired> | { deviceId: string; name: string; addr: string }): UiState => ({
    ...initialUiState,
    devices: [d],
  });

  it('device.presence away sets presence away and online true', () => {
    const next = reduceUiState(stateOf(paired('offline')), { type: 'device.presence', deviceId: 'a', presence: 'away' });
    expect(next.devices[0]).toMatchObject({ presence: 'away', online: true });
  });

  it('device.state offline sets presence offline and online false', () => {
    const next = reduceUiState(stateOf(paired('away')), { type: 'device.state', deviceId: 'a', state: 'offline' });
    expect(next.devices[0]).toMatchObject({ presence: 'offline', online: false });
  });

  it('device.state online keeps a declared away', () => {
    const next = reduceUiState(stateOf(paired('away')), { type: 'device.state', deviceId: 'a', state: 'online' });
    expect(next.devices[0]).toMatchObject({ presence: 'away', online: true });
  });

  it('device.state online replaces a stale offline', () => {
    const next = reduceUiState(stateOf(paired('offline')), { type: 'device.state', deviceId: 'a', state: 'online' });
    expect(next.devices[0]).toMatchObject({ presence: 'online', online: true });
  });

  it('device.state never adds presence to an unpaired device', () => {
    const next = reduceUiState(stateOf({ deviceId: 'a', name: 'A', addr: '1.2.3.4:40001' }), {
      type: 'device.state',
      deviceId: 'a',
      state: 'online',
    });
    expect(next.devices[0].online).toBe(true);
    expect('presence' in next.devices[0]).toBe(false);
  });

  it('device.discovered keeps the presence of a paired device', () => {
    const announce = { type: 'device.discovered' as const, device: { deviceId: 'a', name: 'A', addr: '9.9.9.9:1', online: true } };
    const away = reduceUiState(stateOf(paired('away')), announce);
    expect(away.devices[0]).toMatchObject({ paired: true, presence: 'away', online: true, addr: '9.9.9.9:1' });
    const offline = reduceUiState(stateOf(paired('offline')), announce);
    expect(offline.devices[0]).toMatchObject({ paired: true, presence: 'offline', online: false });
  });

  it('pairing.revoked clears paired and presence, and a later snapshot does not bring presence back', () => {
    const revoked = reduceUiState(stateOf(paired('away')), { type: 'pairing.revoked', deviceId: 'a' });
    expect(revoked.devices[0].paired).toBe(false);
    expect('presence' in revoked.devices[0]).toBe(false);
    const loaded = reduceUiState(revoked, {
      type: 'devices.loaded',
      devices: [{ deviceId: 'a', name: 'A', addr: '1.2.3.4:40001', paired: false }],
    });
    expect(loaded.devices[0].paired).toBe(false);
    expect('presence' in loaded.devices[0]).toBe(false);
  });

  it('pairing.revoked for a device the store does not know changes nothing', () => {
    const state = stateOf(paired('away'));
    expect(reduceUiState(state, { type: 'pairing.revoked', deviceId: 'zz' }).devices).toEqual(state.devices);
  });
});

describe('live device status (UiStateProvider)', () => {
  const A = 'aa'.repeat(16);
  const B = 'bb'.repeat(16);
  const peerA: DeviceInfo = { deviceId: A, name: 'Pixel 9', addr: '', online: true, presence: 'online', paired: true };

  const handlersOf = (engine: DaakEngine) =>
    (engine as unknown as { __handlers: Set<(e: DaakEvent) => void> }).__handlers;
  const emit = (engine: DaakEngine, e: DaakEvent) =>
    act(() => {
      handlersOf(engine).forEach((h) => h(e));
    });
  const flush = () => act(async () => { await Promise.resolve(); });

  function Probe({ id }: { id: string }) {
    const d = useDevice(id);
    return <Text testID={`status-${id}`}>{d === undefined ? 'none' : deviceStatus(d)}</Text>;
  }
  function Count() {
    return <Text testID="count">{String(useDevices().length)}</Text>;
  }

  it('state offline with presence online shows offline', async () => {
    expect(deviceStatus({ ...peerA, online: false, presence: 'online' })).toBe('offline');
    expect(deviceStatus({ ...peerA, online: true, presence: 'offline' })).toBe('offline');
    expect(deviceStatus({ ...peerA, online: true, presence: 'away' })).toBe('away');
    const unpaired: DeviceInfo = { deviceId: B, name: 'B', addr: '' };
    expect(deviceStatus(unpaired)).toBe('offline');
    expect(deviceStatus({ ...unpaired, online: true })).toBe('online');
    // The same rule through the provider: device.state offline wins.
    const engine = fakeEngine([peerA]);
    render(<EngineProvider engine={engine}><Probe id={A} /></EngineProvider>);
    await flush();
    expect(screen.getByTestId(`status-${A}`).props.children).toBe('online');
    emit(engine, { type: 'device.state', deviceId: A, state: 'offline' });
    expect(screen.getByTestId(`status-${A}`).props.children).toBe('offline');
  });

  it('an event before the first fetch is applied after it', async () => {
    const engine = fakeEngine([]);
    let answer: (v: DeviceInfo[]) => void = () => {};
    jest.spyOn(engine, 'devices').mockImplementation(() => new Promise<DeviceInfo[]>((r) => { answer = r; }));
    render(<EngineProvider engine={engine}><Probe id={A} /></EngineProvider>);
    emit(engine, { type: 'device.state', deviceId: A, state: 'offline' });
    expect(screen.getByTestId(`status-${A}`).props.children).toBe('none');
    await act(async () => { answer([peerA]); });
    expect(screen.getByTestId(`status-${A}`).props.children).toBe('offline');
  });

  it('an event for an unknown device is ignored', async () => {
    const engine = fakeEngine([peerA]);
    render(<EngineProvider engine={engine}><Probe id={A} /><Probe id={B} /><Count /></EngineProvider>);
    await flush();
    emit(engine, { type: 'device.state', deviceId: B, state: 'online' });
    emit(engine, { type: 'device.presence', deviceId: B, presence: 'online' });
    await flush();
    expect(screen.getByTestId(`status-${B}`).props.children).toBe('none');
    expect(screen.getByTestId('count').props.children).toBe('1');
    expect(screen.getByTestId(`status-${A}`).props.children).toBe('online');
  });

  it('unsubscribes once on unmount', async () => {
    const engine = fakeEngine([peerA]);
    const real = engine.on.bind(engine);
    const off = jest.fn();
    jest.spyOn(engine, 'on').mockImplementation((cb) => {
      const undo = real(cb);
      return () => { off(); undo(); };
    });
    const view = render(<EngineProvider engine={engine}><Probe id={A} /><Count /></EngineProvider>);
    await flush();
    expect(handlersOf(engine).size).toBe(1);
    view.unmount();
    expect(off).toHaveBeenCalledTimes(1);
    expect(handlersOf(engine).size).toBe(0);
  });

  it('engine.on count does not grow with the number of screens', async () => {
    const count = async (screens: number) => {
      const engine = fakeEngine([peerA]);
      const on = jest.spyOn(engine, 'on');
      const view = render(
        <EngineProvider engine={engine}>
          {Array.from({ length: screens }, (_, i) => <Probe key={i} id={A} />)}
          <Count />
        </EngineProvider>,
      );
      await flush();
      const calls = on.mock.calls.length;
      view.unmount();
      return calls;
    };
    expect(await count(1)).toBe(1);
    expect(await count(5)).toBe(1);
  });

  function Load() {
    const { loaded, error } = useDevicesLoad();
    return <Text testID="load">{`${loaded ? 'loaded' : 'waiting'}:${error}`}</Text>;
  }

  it('a failed first read is retried and loads the devices with no event', async () => {
    jest.useFakeTimers();
    try {
      const engine = fakeEngine([peerA]);
      const devices = jest.spyOn(engine, 'devices').mockRejectedValueOnce(new Error('engine not started'));
      render(<EngineProvider engine={engine}><Probe id={A} /><Load /></EngineProvider>);
      await flush();
      expect(screen.getByTestId('load').props.children).toBe('waiting:engine not started');
      expect(screen.getByTestId(`status-${A}`).props.children).toBe('none');
      await act(async () => { jest.advanceTimersByTime(1000); });
      expect(devices).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('load').props.children).toBe('loaded:');
      expect(screen.getByTestId(`status-${A}`).props.children).toBe('online');
    } finally {
      jest.useRealTimers();
    }
  });

  const tick = async (seconds: number) => {
    for (let i = 0; i < seconds; i += 1) await act(async () => { jest.advanceTimersByTime(1000); });
  };

  // Renamed from 'the retry stops after the last try and keeps the error'.
  // The retry no longer stops. It slows down, because the first launch can
  // start the engine minutes after the store mounts.
  it('after 10 tries the retry slows to every 5 s and keeps the error', async () => {
    jest.useFakeTimers();
    try {
      const engine = fakeEngine([peerA]);
      const devices = jest.spyOn(engine, 'devices').mockRejectedValue(new Error('engine not started'));
      const view = render(<EngineProvider engine={engine}><Load /></EngineProvider>);
      await flush();
      // Reads 2 to 10 come 1 s apart.
      await tick(9);
      expect(devices).toHaveBeenCalledTimes(10);
      // Read 11 comes 5 s after read 10, not 1 s.
      await tick(4);
      expect(devices).toHaveBeenCalledTimes(10);
      await tick(1);
      expect(devices).toHaveBeenCalledTimes(11);
      await tick(5);
      expect(devices).toHaveBeenCalledTimes(12);
      expect(screen.getByTestId('load').props.children).toBe('waiting:engine not started');
      // An event-driven read still works in the slow phase.
      devices.mockResolvedValue([peerA]);
      emit(engine, { type: 'pairing.done', deviceId: A });
      await flush();
      expect(screen.getByTestId('load').props.children).toBe('loaded:');
      view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a read that resolves after 12 rejections loads the devices with no event', async () => {
    jest.useFakeTimers();
    try {
      const engine = fakeEngine([peerA]);
      const devices = jest.spyOn(engine, 'devices');
      for (let i = 0; i < 12; i += 1) devices.mockRejectedValueOnce(new Error('engine not started'));
      render(<EngineProvider engine={engine}><Probe id={A} /><Load /></EngineProvider>);
      await flush();
      // 9 reads at 1 s, then reads 11, 12, and 13 at 5 s: read 13 is at 24 s.
      await tick(30);
      expect(devices).toHaveBeenCalledTimes(13);
      expect(screen.getByTestId('load').props.children).toBe('loaded:');
      expect(screen.getByTestId(`status-${A}`).props.children).toBe('online');
    } finally {
      jest.useRealTimers();
    }
  });

  it('unmount stops the retry in the 1 s phase and in the 5 s phase', async () => {
    jest.useFakeTimers();
    try {
      const fast = fakeEngine([peerA]);
      const fastReads = jest.spyOn(fast, 'devices').mockRejectedValue(new Error('engine not started'));
      const first = render(<EngineProvider engine={fast}><Load /></EngineProvider>);
      await flush();
      expect(fastReads).toHaveBeenCalledTimes(1);
      first.unmount();
      await tick(30);
      expect(fastReads).toHaveBeenCalledTimes(1);

      const slow = fakeEngine([peerA]);
      const slowReads = jest.spyOn(slow, 'devices').mockRejectedValue(new Error('engine not started'));
      const second = render(<EngineProvider engine={slow}><Load /></EngineProvider>);
      await flush();
      await tick(9);
      expect(slowReads).toHaveBeenCalledTimes(10);
      second.unmount();
      await tick(30);
      expect(slowReads).toHaveBeenCalledTimes(10);
    } finally {
      jest.useRealTimers();
    }
  });

  it('one event changes Dashboard and Thread together', async () => {
    const engine = fakeEngine([peerA]);
    // The mount helper: both screens under one provider and one fake engine.
    render(
      <EngineProvider engine={engine}>
        <ToastProvider>
          <DashboardScreen onOpenThread={() => {}} />
          <ThreadScreen peerDeviceId={A} onBack={() => {}} />
        </ToastProvider>
      </EngineProvider>,
    );
    await screen.findByTestId('open-' + A);
    expect((await screen.findAllByText('Pixel 9')).length).toBeGreaterThanOrEqual(2);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.queryAllByText('Not on this network')).toHaveLength(0);
    emit(engine, { type: 'device.state', deviceId: A, state: 'offline' });
    // No timer runs: the store applies the event at once on both screens.
    expect(screen.getAllByText('Not on this network')).toHaveLength(2);
  });
});
