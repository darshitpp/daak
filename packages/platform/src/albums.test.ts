import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurboModuleRegistry } from 'react-native';
import type { MediaRef } from './share';

// The registered modules by name. The real `get` gives null for a missing one.
let registered: Record<string, unknown> = {};
vi.spyOn(TurboModuleRegistry, 'get').mockImplementation(((name: string) => registered[name] ?? null) as typeof TurboModuleRegistry.get);

import {
  ALBUM_SEND,
  MAX_OPEN_HANDLES,
  MAX_STAGED_COPIES,
  albumAccess,
  albumRefs,
  albumsAvailable,
  listAlbums,
  requestAlbumAccess,
} from './albums';
import { PEER, flush, setup } from '../test/batchDriverFakes';
import { MIB, fakeAssets, fakeMediaSource } from '../test/fakeMediaSource';

type Setup = ReturnType<typeof setup>;

/** Mark each in-flight batch done until the plan ends or pauses. */
async function drive(s: Setup): Promise<void> {
  for (let guard = 0; guard < 5000; guard++) {
    await flush();
    const st = s.driver.status(PEER);
    if (st === null || st.paused) return;
    if (st.transferId === undefined) continue;
    s.fe.setState(st.transferId, 'done');
    s.driver.onEvent({ type: 'transfer.done', transferId: st.transferId });
  }
  throw new Error('the plan did not end');
}

const sentFiles = (s: Setup) => s.fe.engine.send.mock.calls.flatMap((c) => c[0].files ?? []);

describe('albums', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    registered = {};
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('peak staged copies stay at or below 8 and open handles at or below 16', async () => {
    expect(MAX_STAGED_COPIES).toBe(8);
    expect(MAX_OPEN_HANDLES).toBe(16);
    const src = fakeMediaSource();
    registered = { DaakShare: src.native };
    const refs = await albumRefs('all');
    // 1000 assets and 10 Live Photos.
    expect(refs).toHaveLength(1010);
    const s = setup({ media: src.media });
    await s.driver.start(PEER, refs, ALBUM_SEND);
    await drive(s);
    expect(s.driver.status(PEER)).toBeNull();
    expect(src.counts.made).toHaveLength(1010);
    expect(src.counts.peakStaged).toBeGreaterThan(0);
    expect(src.counts.peakStaged).toBeLessThanOrEqual(MAX_STAGED_COPIES);
    expect(src.counts.peakOpen).toBeGreaterThan(0);
    expect(src.counts.peakOpen).toBeLessThanOrEqual(MAX_OPEN_HANDLES);
    expect(sentFiles(s)).toHaveLength(1010);
    s.driver.dispose();
  });

  it('the first transfer starts before the last asset is staged', async () => {
    const src = fakeMediaSource();
    registered = { DaakShare: src.native };
    const refs = await albumRefs('all');
    const s = setup({ media: src.media });
    let stagedAtFirstSend = -1;
    const realSend = s.fe.engine.send.getMockImplementation()!;
    s.fe.engine.send.mockImplementation(async (req) => {
      if (stagedAtFirstSend < 0) stagedAtFirstSend = src.counts.made.length;
      return realSend(req);
    });
    await s.driver.start(PEER, refs, ALBUM_SEND);
    expect(stagedAtFirstSend).toBeGreaterThan(0);
    expect(stagedAtFirstSend).toBeLessThan(refs.length);
    await drive(s);
    s.driver.dispose();
  });

  it('an iCloud asset that fails does not block the others', async () => {
    const assets = fakeAssets(40);
    const failing = new Set(['ph:a3', 'ph:a20']);
    const src = fakeMediaSource({ assets, failing });
    registered = { DaakShare: src.native };
    const refs = await albumRefs('all');
    const s = setup({ media: src.media });
    await s.driver.start(PEER, refs, ALBUM_SEND);
    // The first batch holds a3. Its row shows the failure count.
    expect(s.driver.status(PEER)?.skipped).toBe(1);
    await drive(s);
    expect(s.driver.status(PEER)).toBeNull();
    const files = sentFiles(s);
    expect(files).toHaveLength(refs.length - 2);
    expect(files).not.toContain('/cache/ph:a3');
    expect(files).toContain('/cache/ph:a4');
    s.driver.dispose();
  });

  // Final review A4: the skipped count lives in memory. When the plan ends,
  // the screen reads the count once with `takeSkipped`, then it is gone.
  it('a finished album plan with skipped items shows one final notice', async () => {
    const assets = fakeAssets(20);
    const src = fakeMediaSource({ assets, failing: new Set(['ph:a3', 'ph:a15']) });
    registered = { DaakShare: src.native };
    const s = setup({ media: src.media });
    await s.driver.start(PEER, await albumRefs('all'), ALBUM_SEND);
    // The plan runs. Nothing to tell yet.
    expect(s.driver.takeSkipped(PEER)).toBe(0);
    await drive(s);
    expect(s.driver.status(PEER)).toBeNull();
    expect(s.driver.takeSkipped(PEER)).toBe(2);
    expect(s.driver.takeSkipped(PEER)).toBe(0);
    s.driver.dispose();
  });

  it('a finished plan with no skipped item has no notice', async () => {
    const src = fakeMediaSource({ assets: fakeAssets(4) });
    registered = { DaakShare: src.native };
    const s = setup({ media: src.media });
    await s.driver.start(PEER, await albumRefs('all'), ALBUM_SEND);
    await drive(s);
    expect(s.driver.takeSkipped(PEER)).toBe(0);
    s.driver.dispose();
  });

  it('a Live Photo gives 2 items', async () => {
    const src = fakeMediaSource({ assets: [{ id: 'live', size: MIB, live: true }] });
    registered = { DaakShare: src.native };
    const [album] = await listAlbums();
    expect(album.count).toBe(2);
    const refs = await albumRefs(album.id);
    expect(refs.map((r) => r.name)).toEqual(['IMG_live.HEIC', 'IMG_live.MOV']);
    const s = setup({ media: src.media });
    await s.driver.start(PEER, refs, ALBUM_SEND);
    await drive(s);
    expect(sentFiles(s)).toEqual(['/cache/ph:live', '/cache/ph:live:video']);
    s.driver.dispose();
  });

  it('skip iCloud-only leaves those assets out', async () => {
    // The native side ignores the flag here. The facade still filters.
    const src = fakeMediaSource({ ignoreSkip: true });
    registered = { DaakShare: src.native };
    const all = await albumRefs('all');
    expect(all.filter((r) => r.iCloud)).toHaveLength(20);
    const kept = await albumRefs('all', { skipICloud: true });
    expect(src.native.albumRefs).toHaveBeenLastCalledWith('all', true);
    expect(kept).toHaveLength(all.length - 20);
    expect(kept.some((r: MediaRef) => r.iCloud)).toBe(false);
  });

  it('a staging copy is deleted when its row ends, fails, or is canceled', async () => {
    // Ends: every copy goes, and none stays when the plan ends.
    {
      const src = fakeMediaSource({ assets: fakeAssets(20) });
      registered = { DaakShare: src.native };
      const s = setup({ media: src.media });
      await s.driver.start(PEER, await albumRefs('all'), ALBUM_SEND);
      await drive(s);
      expect(src.counts.made.length).toBeGreaterThan(0);
      expect(src.staged.size).toBe(0);
      expect([...src.counts.discarded].sort()).toEqual([...src.counts.made].sort());
      s.driver.dispose();
    }
    // Fails: the engine refuses the send. The copies of that batch go.
    {
      const src = fakeMediaSource({ assets: fakeAssets(20) });
      registered = { DaakShare: src.native };
      const s = setup({ media: src.media });
      s.fe.engine.send.mockRejectedValueOnce(new Error('E_SEND'));
      await s.driver.start(PEER, await albumRefs('all'), ALBUM_SEND);
      expect(s.driver.status(PEER)).toMatchObject({ paused: true, error: 'FAILED' });
      expect(src.counts.made).toHaveLength(MAX_STAGED_COPIES);
      expect(src.staged.size).toBe(0);
      s.driver.dispose();
    }
    // Canceled: a stop while the batch copies. The copies made so far go.
    {
      const src = fakeMediaSource({ assets: fakeAssets(20) });
      registered = { DaakShare: src.native };
      const s = setup({ media: src.media });
      const realCopy = src.media.materialize.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      src.media.materialize.mockImplementation(async (token: string) => {
        if (src.counts.made.length === 3) await gate;
        return realCopy(token);
      });
      const started = s.driver.start(PEER, await albumRefs('all'), ALBUM_SEND);
      await flush();
      expect(src.counts.made).toHaveLength(3);
      const stopped = s.driver.stop(PEER);
      release();
      await started;
      await stopped;
      expect(s.fe.engine.send).not.toHaveBeenCalled();
      expect(src.staged.size).toBe(0);
      expect(s.driver.status(PEER)).toBeNull();
      s.driver.dispose();
    }
  });

  // Task 12b fix round 1: iOS gives `bytes: 0` (an unknown size), because a
  // byte sum over a large library is too slow. The count stays the ref count.
  it('an album with bytes 0 (unknown size) is kept with its count', async () => {
    const native = {
      ...fakeMediaSource().native,
      listAlbums: vi.fn(async () => JSON.stringify([{ id: 'r', name: 'Recents', count: 3, bytes: 0 }])),
    };
    registered = { DaakShare: native };
    expect(await listAlbums()).toEqual([{ id: 'r', name: 'Recents', count: 3, bytes: 0 }]);
  });

  it('albums are unavailable when the native method is missing', async () => {
    // No module.
    expect(albumsAvailable()).toBe(false);
    expect(await albumAccess()).toBe('unavailable');
    expect(await requestAlbumAccess()).toBe('denied');
    expect(await listAlbums()).toEqual([]);
    expect(await albumRefs('x')).toEqual([]);
    // An old native build: the module has no album methods.
    registered = { DaakShare: { pickMedia: async () => '[]' } };
    expect(albumsAvailable()).toBe(false);
    expect(await albumAccess()).toBe('unavailable');
    // A native build with the methods.
    registered = { DaakShare: fakeMediaSource().native };
    expect(albumsAvailable()).toBe(true);
    expect(await albumAccess()).toBe('full');
  });

  // Final review A3 (c): a failed native read is not an answer. The picker
  // keeps the last state, so this layer must not turn the failure into
  // `denied`. An unknown word is an answer and still reads as `denied`.
  it('a rejected access read keeps the last state and does not cancel staging', async () => {
    const native = {
      ...fakeMediaSource().native,
      albumAccess: vi.fn(async (): Promise<string> => {
        throw new Error('E_BUSY');
      }),
    };
    registered = { DaakShare: native };
    await expect(albumAccess()).rejects.toThrow('E_BUSY');
    native.albumAccess = vi.fn(async () => 'surprise');
    expect(await albumAccess()).toBe('denied');
  });
});
