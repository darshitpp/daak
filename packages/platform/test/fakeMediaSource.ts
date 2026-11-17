// A fake media library for the album tests. It has two parts:
// - `native`: the methods that the native module gives (Task 12b). Each result
//   is JSON text, as from the real bridge.
// - `media`: the media deps of the batch driver. It counts the staged copies
//   (made and not yet deleted) and the open handles (copies in progress).
import { vi } from 'vitest';

export type FakeAccess = 'full' | 'limited' | 'denied';
export type FakeAsset = { id: string; size: number; iCloud?: boolean; live?: boolean };
export type FakeAlbum = { id: string; name: string; assets: string[]; coverUri?: string };

export const MIB = 1024 * 1024;

/** `n` assets. Every 50th asset is iCloud-only, and every 100th asset is a Live Photo. */
export function fakeAssets(n = 1000): FakeAsset[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `a${i}`,
    size: (1 + (i % 7)) * MIB,
    iCloud: i % 50 === 49 ? true : undefined,
    live: i % 100 === 0 ? true : undefined,
  }));
}

export function fakeMediaSource(opts: {
  assets?: FakeAsset[];
  /** The albums. Default: one album "All" with every asset. */
  albums?: FakeAlbum[];
  /** The permission source. Default: full access. */
  access?: () => FakeAccess;
  /** The answer of a request. Default: the value of `access`. */
  request?: () => FakeAccess;
  /** True: the native side ignores `skipICloud`. The facade must filter. */
  ignoreSkip?: boolean;
  /** These tokens fail to copy with NOT_DOWNLOADED. */
  failing?: Set<string>;
} = {}) {
  const assets = opts.assets ?? fakeAssets();
  const byId = new Map(assets.map((a) => [a.id, a]));
  const albums = opts.albums ?? [{ id: 'all', name: 'All', assets: assets.map((a) => a.id) }];
  const access = opts.access ?? (() => 'full' as const);
  const failing = opts.failing ?? new Set<string>();

  // A Live Photo gives 2 refs: the still image and the video.
  const refsOf = (a: FakeAsset) => {
    const base = { size: a.size, ...(a.iCloud ? { iCloud: true } : {}) };
    const still = { token: `ph:${a.id}`, name: `IMG_${a.id}.HEIC`, ...base };
    if (!a.live) return [still];
    return [still, { token: `ph:${a.id}:video`, name: `IMG_${a.id}.MOV`, ...base }];
  };
  const sizeOf = (token: string) => byId.get(token.split(':')[1])?.size ?? 0;

  const native = {
    albumAccess: vi.fn(async () => access()),
    requestAlbumAccess: vi.fn(async () => (opts.request ?? access)()),
    listAlbums: vi.fn(async () =>
      JSON.stringify(
        albums.map((al) => {
          const list = al.assets.map((id) => byId.get(id)!);
          return {
            id: al.id,
            name: al.name,
            count: list.reduce((n, a) => n + (a.live ? 2 : 1), 0),
            bytes: list.reduce((n, a) => n + (a.live ? 2 : 1) * a.size, 0),
            ...(al.coverUri ? { coverUri: al.coverUri } : {}),
          };
        }),
      ),
    ),
    albumRefs: vi.fn(async (albumId: string, skipICloud: boolean) => {
      const al = albums.find((x) => x.id === albumId);
      if (!al) return '[]';
      const list = al.assets.map((id) => byId.get(id)!).filter((a) => opts.ignoreSkip || !skipICloud || !a.iCloud);
      return JSON.stringify(list.flatMap(refsOf));
    }),
  };

  // The staged copies (path to bytes) and the open handles.
  const staged = new Set<string>();
  let open = 0;
  const counts = { peakStaged: 0, peakOpen: 0, made: [] as string[], discarded: [] as string[] };
  const media = {
    materialize: vi.fn(async (token: string) => {
      open += 1;
      counts.peakOpen = Math.max(counts.peakOpen, open);
      try {
        // The copy takes some steps, so a parallel caller would show.
        await Promise.resolve();
        await Promise.resolve();
        if (failing.has(token)) throw new Error('NOT_DOWNLOADED');
        const path = `/cache/${token}`;
        staged.add(path);
        counts.made.push(path);
        counts.peakStaged = Math.max(counts.peakStaged, staged.size);
        return path;
      } finally {
        open -= 1;
      }
    }),
    discard: vi.fn(async (path: string) => {
      staged.delete(path);
      counts.discarded.push(path);
    }),
    freeBytes: vi.fn(async () => 100 * 1024 ** 3),
    release: vi.fn(async (_tokens: string[]) => {}),
  };

  return { native, media, counts, staged, sizeOf, open: () => open };
}
