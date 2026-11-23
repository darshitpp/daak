import { describe, expect, it, vi } from 'vitest';

vi.mock('@daak/rn-fspaths', () => ({
  default: {
    chooseDownloadFolder: vi.fn(async () => undefined),
    downloadFolderName: vi.fn(async () => null),
    openFile: vi.fn(),
    fileSizes: vi.fn(),
    folderStats: vi.fn(),
    discardPickedCopy: vi.fn(),
    sweepPickedCopies: vi.fn(),
    freeBytes: vi.fn(),
  },
}));

import { TurboModuleRegistry } from 'react-native';
import NativeDaakFsPaths from '@daak/rn-fspaths';
import {
  chooseDownloadFolder,
  discardPickedCopy,
  fileSizes,
  folderStats,
  freeBytes,
  openFile,
  sweepPickedCopies,
} from './fspaths';

// The share module. A test reads the order of its thumbnail and the delete.
const calls: string[] = [];
const shareModule = {
  makeThumbnail: vi.fn(async (p: string) => {
    calls.push(`thumb ${p}`);
    return 'file:///t.jpg';
  }),
};
vi.spyOn(TurboModuleRegistry, 'get').mockImplementation(((name: string) =>
  name === 'DaakShare' ? shareModule : null) as typeof TurboModuleRegistry.get);

const native = vi.mocked(NativeDaakFsPaths);
// The folder methods are plain mocks at run time. A test removes one, because
// an old native build can lack it.
const folderMocks = NativeDaakFsPaths as unknown as Record<
  'folderStats' | 'discardPickedCopy' | 'sweepPickedCopies',
  ReturnType<typeof vi.fn>
>;

describe('fspaths facade', () => {
  // A CANCELLED picker resolves `nil` natively, and the bridge delivers
  // `undefined` for it rather than `null`. DownloadFolderRow reads `null` as
  // "the user cancelled, change nothing" and any other value as a new name, so
  // an `undefined` slipped past its guard and set the name to undefined -- the
  // row fell back to "This app's own storage" and CLEARED a folder the user
  // still had. Measured on the iPhone 17 simulator: closing the picker reverted
  // a folder that had just been chosen.
  it('turns a cancelled picker into null, never undefined', async () => {
    native.chooseDownloadFolder.mockResolvedValueOnce(undefined as unknown as string);
    await expect(chooseDownloadFolder()).resolves.toBeNull();
  });

  it('returns a chosen folder as a friendly name', async () => {
    native.chooseDownloadFolder.mockResolvedValueOnce('/a/folder');
    await expect(chooseDownloadFolder()).resolves.toBe('a / folder');
  });

  it('openFile forwards the path and returns the native answer', async () => {
    native.openFile.mockResolvedValue(true);
    await expect(openFile('/data/daak/downloads/a.pdf')).resolves.toBe(true);
    expect(native.openFile).toHaveBeenCalledWith('/data/daak/downloads/a.pdf');
  });

  it('openFile resolves false when the native call rejects', async () => {
    native.openFile.mockRejectedValue(new Error('E_FSPATHS'));
    await expect(openFile('/gone')).resolves.toBe(false);
  });

  it('fileSizes forwards the paths and returns the native answer', async () => {
    native.fileSizes.mockResolvedValue([10, null]);
    await expect(fileSizes(['/a', '/gone'])).resolves.toEqual([10, null]);
    expect(native.fileSizes).toHaveBeenCalledWith(['/a', '/gone']);
  });

  it('fileSizes gives null for every path when the native call rejects', async () => {
    native.fileSizes.mockRejectedValue(new Error('E_FSPATHS'));
    await expect(fileSizes(['/a', '/b'])).resolves.toEqual([null, null]);
  });
});

describe('folder picker facade', () => {
  it('folderStats forwards the path and returns the counts', async () => {
    folderMocks.folderStats.mockResolvedValueOnce({ files: 3, bytes: 99 });
    await expect(folderStats('/d')).resolves.toEqual({ files: 3, bytes: 99 });
    expect(folderMocks.folderStats).toHaveBeenCalledWith('/d');
  });

  it('the facade passes the list through and still works when native returns no list', async () => {
    const list = [{ path: 'a.txt', size: 1 }, { path: 'pics/b.jpg', size: 2 }];
    folderMocks.folderStats.mockResolvedValueOnce({ files: 5000, bytes: 99, list });
    await expect(folderStats('/d')).resolves.toEqual({ files: 5000, bytes: 99, list });
    // An old native build gives no list. The answer then has no list key.
    folderMocks.folderStats.mockResolvedValueOnce({ files: 3, bytes: 99 });
    const old = await folderStats('/d');
    expect(old).toEqual({ files: 3, bytes: 99 });
    expect(old).not.toHaveProperty('list');
  });

  it('the facade drops a list entry that is not a clean relative path', async () => {
    const list = [
      { path: 'ok/a.txt', size: 1 },
      { path: '../up.txt', size: 1 },
      { path: 'a/../b.txt', size: 1 },
      { path: '/abs.txt', size: 1 },
      { path: 'a//b.txt', size: 1 },
      { path: './c.txt', size: 1 },
      { path: '', size: 1 },
      { path: 'bad-size.txt', size: -1 },
    ];
    folderMocks.folderStats.mockResolvedValueOnce({ files: 8, bytes: 8, list });
    await expect(folderStats('/d')).resolves.toEqual({ files: 8, bytes: 8, list: [{ path: 'ok/a.txt', size: 1 }] });
  });

  it('folderStats returns null when the native call rejects', async () => {
    folderMocks.folderStats.mockRejectedValueOnce(new Error('boom'));
    await expect(folderStats('/d')).resolves.toBeNull();
  });

  it('folderStats returns null when the native call is missing', async () => {
    const saved = folderMocks.folderStats;
    (native as { folderStats?: unknown }).folderStats = undefined;
    await expect(folderStats('/d')).resolves.toBeNull();
    (native as { folderStats?: unknown }).folderStats = saved;
  });

  it('discardPickedCopy forwards the path and never rejects', async () => {
    folderMocks.discardPickedCopy.mockResolvedValueOnce(undefined);
    await discardPickedCopy('/c');
    expect(folderMocks.discardPickedCopy).toHaveBeenCalledWith('/c');
    folderMocks.discardPickedCopy.mockRejectedValueOnce(new Error('boom'));
    await expect(discardPickedCopy('/c')).resolves.toBeUndefined();
  });

  it('discardPickedCopy makes the thumbnail first, then deletes the copy', async () => {
    calls.length = 0;
    folderMocks.discardPickedCopy.mockImplementationOnce(async (p: string) => { calls.push(`delete ${p}`); });
    await discardPickedCopy('/c/daak-send/u/a.jpg');
    expect(calls).toEqual(['thumb /c/daak-send/u/a.jpg', 'delete /c/daak-send/u/a.jpg']);
  });

  it('discardPickedCopy still deletes when the thumbnail rejects or is null', async () => {
    for (const bad of [() => Promise.reject(new Error('boom')), () => Promise.resolve(null)]) {
      shareModule.makeThumbnail.mockImplementationOnce(bad as never);
      folderMocks.discardPickedCopy.mockClear();
      folderMocks.discardPickedCopy.mockResolvedValueOnce(undefined);
      await discardPickedCopy('/c/daak-send/u/a.jpg');
      expect(folderMocks.discardPickedCopy).toHaveBeenCalledWith('/c/daak-send/u/a.jpg');
    }
  });

  it('sweepPickedCopies calls native and never rejects', async () => {
    folderMocks.sweepPickedCopies.mockResolvedValueOnce(undefined);
    await sweepPickedCopies();
    expect(folderMocks.sweepPickedCopies).toHaveBeenCalledTimes(1);
    folderMocks.sweepPickedCopies.mockRejectedValueOnce(new Error('boom'));
    await expect(sweepPickedCopies()).resolves.toBeUndefined();
  });
});

describe('freeBytes', () => {
  it('freeBytes returns the native number', async () => {
    native.freeBytes.mockResolvedValueOnce(5 * 1024 ** 3);
    await expect(freeBytes()).resolves.toBe(5 * 1024 ** 3);
  });

  it('a native rejection is not swallowed', async () => {
    native.freeBytes.mockRejectedValueOnce(new Error('E_FREE_BYTES'));
    await expect(freeBytes()).rejects.toThrow('E_FREE_BYTES');
  });

  it('a NaN, negative, or non-number value rejects', async () => {
    for (const bad of [NaN, Infinity, -1, '7', null, undefined]) {
      native.freeBytes.mockResolvedValueOnce(bad as never);
      await expect(freeBytes()).rejects.toThrow(/free space/);
    }
  });
});
