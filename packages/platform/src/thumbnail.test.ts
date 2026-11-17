import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TurboModuleRegistry } from 'react-native';

// The native module. A test sets or deletes `makeThumbnail` on it.
const native: { makeThumbnail?: (path: string) => Promise<string | null> } = {};
// The registered modules by name. The real `get` gives null for a missing one.
let registered: Record<string, unknown> = {};
vi.spyOn(TurboModuleRegistry, 'get').mockImplementation(((name: string) => registered[name] ?? null) as typeof TurboModuleRegistry.get);

import { makeThumbnail } from './thumbnail';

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
