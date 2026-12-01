import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TurboModuleRegistry } from 'react-native';

// The native module. A test sets or deletes `makeThumbnail` on it.
const native: { makeThumbnail?: (path: string) => Promise<string | null> } = {};
// The registered modules by name. The real `get` gives null for a missing one.
let registered: Record<string, unknown> = {};
vi.spyOn(TurboModuleRegistry, 'get').mockImplementation(((name: string) => registered[name] ?? null) as typeof TurboModuleRegistry.get);

import { discardThumbnail, makeThumbnail, notificationThumb, thumbForNotification, thumbnailThenDiscard } from './thumbnail';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('makeThumbnail', () => {
  beforeEach(() => {
    delete native.makeThumbnail;
    registered = { DaakShare: native };
  });

  it('at most 2 calls at once', async () => {
    let now = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    native.makeThumbnail = vi.fn((p: string) => {
      now += 1;
      peak = Math.max(peak, now);
      return new Promise<string>((resolve) => gates.push(() => { now -= 1; resolve(`/cache/${p}`); }));
    });
    const all = Promise.all(['a', 'b', 'c', 'd', 'e'].map((p) => makeThumbnail(p)));
    await tick();
    expect(native.makeThumbnail).toHaveBeenCalledTimes(2);
    while (gates.length > 0) { gates.shift()!(); await tick(); }
    expect(await all).toEqual(['/cache/a', '/cache/b', '/cache/c', '/cache/d', '/cache/e']);
    expect(peak).toBe(2);
    expect(native.makeThumbnail).toHaveBeenCalledTimes(5);
  });

  it('a missing native method resolves null', async () => {
    expect(await makeThumbnail('/d/a.jpg')).toBeNull();
  });

  it('a native rejection resolves null and frees the slot', async () => {
    native.makeThumbnail = vi.fn(async () => { throw new Error('decode'); });
    expect(await makeThumbnail('/d/a.jpg')).toBeNull();
    expect(await makeThumbnail('/d/b.jpg')).toBeNull();
    expect(await makeThumbnail('/d/c.jpg')).toBeNull();
    native.makeThumbnail = vi.fn(async () => '/cache/x');
    expect(await makeThumbnail('/d/x.jpg')).toBe('/cache/x');
  });

  it('a native undefined resolves null', async () => {
    native.makeThumbnail = vi.fn(async () => undefined as unknown as string);
    expect(await makeThumbnail('/d/a.jpg')).toBeNull();
  });

  it('the macOS module serves when DaakShare is absent', async () => {
    const mac = { makeThumbnail: vi.fn(async (p: string) => `file:///mac/${p}`) };
    registered = { DaakSystemShare: mac };
    expect(await makeThumbnail('a.jpg')).toBe('file:///mac/a.jpg');
    expect(mac.makeThumbnail).toHaveBeenCalledWith('a.jpg');
  });

  it('no registered module resolves null', async () => {
    registered = {};
    expect(await makeThumbnail('/d/a.jpg')).toBeNull();
  });
});

describe('discardThumbnail', () => {
  beforeEach(() => {
    registered = { DaakShare: native };
  });

  it('calls the native discard with the path', async () => {
    const discard = vi.fn(async () => undefined);
    registered = { DaakShare: { discardThumbnail: discard } };
    await discardThumbnail('file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg');
    expect(discard).toHaveBeenCalledWith('file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg');
  });

  it('does not throw when the native method is missing or rejects', async () => {
    await expect(discardThumbnail('/x.jpg')).resolves.toBeUndefined();
    registered = { DaakShare: { discardThumbnail: async () => { throw new Error('io'); } } };
    await expect(discardThumbnail('/x.jpg')).resolves.toBeUndefined();
  });
});

describe('thumbForNotification', () => {
  type Item = Parameters<typeof thumbForNotification>[0][number];
  const item = (fields: Partial<Item> = {}): Item => ({
    type: 'file',
    name: 'IMG_1.jpg',
    state: 'done',
    destPath: '/docs/daak/downloads/IMG_1.jpg',
    direction: 'in',
    ...fields,
  });
  const make = (out: Record<string, string | null>) => vi.fn(async (p: string) => out[p] ?? null);
  const paired = { peerPaired: true };

  it('gives the first done image thumbnail', async () => {
    const m = make({ '/d/b.jpg': '/c/thumbs/b.jpg', '/d/c.mov': '/c/thumbs/c.jpg' });
    const items = [item({ name: 'a.txt', destPath: '/d/a.txt' }), item({ name: 'b.jpg', destPath: '/d/b.jpg' }), item({ name: 'c.mov', destPath: '/d/c.mov' })];
    expect(await thumbForNotification(items, m, paired)).toBe('/c/thumbs/b.jpg');
    expect(m).toHaveBeenCalledTimes(1);
    expect(m).toHaveBeenCalledWith('/d/b.jpg');
    // A video counts too.
    expect(await thumbForNotification([item({ name: 'c.mov', destPath: '/d/c.mov' })], m, paired)).toBe('/c/thumbs/c.jpg');
  });

  it('gives null for text only, quarantined, verifying, failed and pending-peer', async () => {
    const m = vi.fn(async () => '/c/thumbs/x.jpg');
    expect(await thumbForNotification([item({ type: 'text', name: null, destPath: null })], m, paired)).toBeNull();
    for (const state of ['quarantined', 'verifying', 'failed', 'pending', 'receiving'] as const) {
      expect(await thumbForNotification([item({ state })], m, paired)).toBeNull();
    }
    // A sent item is not a received photo.
    expect(await thumbForNotification([item({ direction: 'out' })], m, paired)).toBeNull();
    // A pending or unpaired peer.
    expect(await thumbForNotification([item()], m, { peerPaired: false })).toBeNull();
    expect(await thumbForNotification([], m, paired)).toBeNull();
    expect(m).not.toHaveBeenCalled();
  });

  it('tries the next image when the first decode fails', async () => {
    const m = make({ '/d/2.png': '/c/thumbs/2.jpg' });
    const items = [item({ name: '1.jpg', destPath: '/d/1.jpg' }), item({ name: '2.png', destPath: '/d/2.png' })];
    expect(await thumbForNotification(items, m, paired)).toBe('/c/thumbs/2.jpg');
    expect(m.mock.calls.map((c) => c[0])).toEqual(['/d/1.jpg', '/d/2.png']);
  });

  it('stops after 3 failed decodes', async () => {
    const m = vi.fn(async () => null);
    const items = [1, 2, 3, 4].map((n) => item({ name: `${n}.jpg`, destPath: `/d/${n}.jpg` }));
    expect(await thumbForNotification(items, m, paired)).toBeNull();
    expect(m).toHaveBeenCalledTimes(3);
  });

  it('never throws', async () => {
    const boom = vi.fn(async () => { throw new Error('decode'); });
    await expect(thumbForNotification([item()], boom, paired)).resolves.toBeNull();
    const gone = { peerPaired: true, stillThere: async () => { throw new Error('db'); } };
    await expect(thumbForNotification([item()], vi.fn(async () => '/c/thumbs/x.jpg'), gone)).resolves.toBeNull();
    await expect(thumbForNotification(null as unknown as Item[], boom, paired)).resolves.toBeNull();
  });

  it('deletes the file when the transfer is gone after the decode', async () => {
    const discard = vi.fn(async () => undefined);
    const m = vi.fn(async () => '/c/thumbs/x.jpg');
    const out = await thumbForNotification([item()], m, { peerPaired: true, stillThere: async () => false, discard });
    expect(out).toBeNull();
    expect(discard).toHaveBeenCalledWith('/c/thumbs/x.jpg');
    // A transfer that is still there keeps its file.
    discard.mockClear();
    expect(await thumbForNotification([item()], m, { peerPaired: true, stillThere: async () => true, discard })).toBe('/c/thumbs/x.jpg');
    expect(discard).not.toHaveBeenCalled();
  });

  it('deletes the file when the second read rejects', async () => {
    const discard = vi.fn(async () => undefined);
    const out = await thumbForNotification([item()], vi.fn(async () => '/c/thumbs/x.jpg'), {
      peerPaired: true,
      stillThere: async () => { throw new Error('db'); },
      discard,
    });
    expect(out).toBeNull();
    expect(discard).toHaveBeenCalledWith('/c/thumbs/x.jpg');
  });

  it('a path with .. or a null byte gives null', async () => {
    const m = vi.fn(async () => '/c/thumbs/x.jpg');
    for (const destPath of ['/d/../etc/a.jpg', '/d/a\0.jpg', 'd/a.jpg', 'content://media/1.jpg', '']) {
      expect(await thumbForNotification([item({ destPath })], m, paired)).toBeNull();
    }
    expect(m).not.toHaveBeenCalled();
  });
});

describe('notificationThumb', () => {
  const T = 'aa'.repeat(16);
  const P = 'bb'.repeat(16);
  function engine(paired: boolean, state: 'done' | 'quarantined' = 'done') {
    let reads = 0;
    return {
      reads: () => reads,
      devices: async () => [{ deviceId: P, name: 'x', addr: '', paired }],
      listThread: async () => {
        reads += 1;
        return {
          olderCursor: null,
          items: [
            { transferId: 'other', itemIndex: 0, direction: 'in' as const, type: 'file' as const, name: 'o.jpg', size: 1, text: null, state: 'done' as const, destPath: '/d/o.jpg', at: 1, transferState: 'done', error: null, group: null },
            { transferId: T, itemIndex: 0, direction: 'in' as const, type: 'file' as const, name: 'p.jpg', size: 1, text: null, state, destPath: '/d/p.jpg', at: 1, transferState: 'done', error: null, group: null },
          ],
        };
      },
    };
  }

  it('reads the items of the transfer and the pairing of the peer', async () => {
    const m = vi.fn(async (p: string) => `/c/thumbs/${p.length}.jpg`);
    expect(await notificationThumb(engine(true), { transferId: T, peerDeviceId: P }, m, vi.fn())).toBe('/c/thumbs/8.jpg');
    expect(m).toHaveBeenCalledWith('/d/p.jpg');
    expect(await notificationThumb(engine(false), { transferId: T, peerDeviceId: P }, m, vi.fn())).toBeNull();
    expect(await notificationThumb(engine(true, 'quarantined'), { transferId: T, peerDeviceId: P }, m, vi.fn())).toBeNull();
  });

  it('never throws when the engine rejects', async () => {
    const bad = { devices: async () => { throw new Error('x'); }, listThread: async () => { throw new Error('x'); } };
    await expect(notificationThumb(bad, { transferId: T, peerDeviceId: P }, vi.fn(), vi.fn())).resolves.toBeNull();
  });
});

describe('thumbnailThenDiscard', () => {
  it('makes the thumbnail first and deletes the copy after it', async () => {
    const order: string[] = [];
    let release: (v: string | null) => void = () => {};
    const make = vi.fn((p: string) => {
      order.push(`make ${p}`);
      return new Promise<string | null>((r) => { release = r; });
    });
    const discard = vi.fn(async (p: string) => { order.push(`discard ${p}`); });
    const done = thumbnailThenDiscard('/c/daak-send/u/a.jpg', discard, make);
    await tick();
    // The delete waits for the thumbnail.
    expect(discard).not.toHaveBeenCalled();
    release('file:///t.jpg');
    await done;
    expect(order).toEqual(['make /c/daak-send/u/a.jpg', 'discard /c/daak-send/u/a.jpg']);
  });

  it('deletes the copy when the thumbnail resolves null or rejects', async () => {
    for (const make of [async () => null, async () => { throw new Error('boom'); }]) {
      const discard = vi.fn(async () => undefined);
      await thumbnailThenDiscard('/c/daak-send/u/a.jpg', discard, make);
      expect(discard).toHaveBeenCalledWith('/c/daak-send/u/a.jpg');
    }
  });

  it('makeThumbnail is the default thumbnail step', async () => {
    registered = { DaakShare: native };
    native.makeThumbnail = vi.fn(async () => 'file:///t.jpg');
    const discard = vi.fn(async () => undefined);
    await thumbnailThenDiscard('/c/daak-send/u/a.jpg', discard);
    expect(native.makeThumbnail).toHaveBeenCalledWith('/c/daak-send/u/a.jpg');
    expect(discard).toHaveBeenCalledTimes(1);
  });
});
