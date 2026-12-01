import { describe, expect, it, vi } from 'vitest';
import { createTransferProgress, fileCount, type TransferNames } from './notifyProgress';

const flush = () => new Promise((r) => setTimeout(r, 0));

const progress = (transferId: string, bytesDone: number, bytesTotal = 100) =>
  ({ type: 'transfer.progress', transferId, bytesDone, bytesTotal }) as const;

describe('createTransferProgress', () => {
  const setup = (names: Record<string, TransferNames>) => {
    const onProgress = vi.fn();
    const onFinish = vi.fn();
    const describeTransfer = vi.fn(async (id: string) => {
      const n = names[id];
      if (!n) throw new Error('no row');
      return n;
    });
    const track = createTransferProgress({ describe: describeTransfer, onProgress, onFinish });
    return { track, onProgress, onFinish, describeTransfer };
  };

  it('sends each progress with the names of its transfer', async () => {
    const { track, onProgress } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track(progress('t1', 10));
    await flush();
    track(progress('t1', 20));
    expect(onProgress.mock.calls).toEqual([
      ['t1', 'Pixel', 'a.jpg', 10, 100, 1],
      ['t1', 'Pixel', 'a.jpg', 20, 100, 1],
    ]);
  });

  it('looks up the names once for each transfer', async () => {
    const { track, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track(progress('t1', 10));
    track(progress('t1', 20));
    await flush();
    track(progress('t1', 30));
    expect(describeTransfer).toHaveBeenCalledTimes(1);
  });

  it('uses empty names when the lookup fails', async () => {
    const { track, onProgress } = setup({});
    track(progress('t9', 5));
    await flush();
    expect(onProgress).toHaveBeenLastCalledWith('t9', '', '', 5, 100, 0);
  });

  it('forgets a transfer when it ends', async () => {
    const { track, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track(progress('t1', 10));
    await flush();
    track({ type: 'transfer.done', transferId: 't1' });
    track(progress('t1', 10));
    await flush();
    expect(describeTransfer).toHaveBeenCalledTimes(2);
  });

  // Final review A2: the in-app Stop forgets the transfer. A late chunk of the
  // canceled send does not put its names back on the notification.
  it('after an in-app stop the title and the notification are cleared', async () => {
    const { track, onProgress, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track(progress('t1', 10));
    await flush();
    track.forget('t1');
    track(progress('t1', 20));
    await flush();
    expect(onProgress.mock.calls).toEqual([['t1', 'Pixel', 'a.jpg', 10, 100, 1]]);
    expect(describeTransfer).toHaveBeenCalledTimes(1);
  });

  it('forgetting an unknown id is a no-op', async () => {
    const { track, onProgress } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track.forget('nobody');
    track(progress('t1', 10));
    await flush();
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("stopping one of two transfers keeps the other's title", async () => {
    const { track, onProgress } = setup({
      a: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 },
      b: { deviceName: 'Mac', fileName: 'b.jpg', itemCount: 1 },
    });
    track(progress('a', 10));
    track(progress('b', 10));
    await flush();
    track.forget('a');
    track(progress('a', 20));
    track(progress('b', 20));
    expect(onProgress).toHaveBeenLastCalledWith('b', 'Mac', 'b.jpg', 20, 100, 1);
    expect(onProgress.mock.calls.filter((c) => c[0] === 'a')).toHaveLength(1);
  });

  it('finishes the transfer on done and on failed', async () => {
    const { track, onFinish } = setup({
      a: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 3 },
      b: { deviceName: 'Mac', fileName: 'b.jpg', itemCount: 5 },
    });
    track(progress('a', 10));
    track(progress('b', 10));
    await flush();
    track({ type: 'transfer.done', transferId: 'a' });
    expect(onFinish.mock.calls).toEqual([['a']]);
    track({ type: 'transfer.failed', transferId: 'b', error: 'x' } as never);
    expect(onFinish.mock.calls).toEqual([['a'], ['b']]);
  });

  it('finishes the transfer on an in-app stop', async () => {
    const { track, onFinish } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg', itemCount: 1 } });
    track(progress('t1', 10));
    await flush();
    track.forget('t1');
    expect(onFinish).toHaveBeenCalledWith('t1');
  });

  it('passes the item count of the transfer with each progress', async () => {
    const { track, onProgress } = setup({ t1: { deviceName: 'Pixel', fileName: '3 items', itemCount: 3 } });
    track(progress('t1', 10));
    await flush();
    track(progress('t1', 20));
    expect(onProgress.mock.calls.map((c) => c[5])).toEqual([3, 3]);
  });
});

describe('fileCount', () => {
  it('gives 0 for a text-only transfer', () => {
    expect(fileCount({ kind: 'text', itemCount: 1 })).toBe(0);
  });

  it('gives the item count of a media or a batch transfer', () => {
    expect(fileCount({ kind: 'media', itemCount: 1 })).toBe(1);
    expect(fileCount({ kind: 'batch', itemCount: 5 })).toBe(5);
  });

  it('gives 0 for no row', () => {
    expect(fileCount(undefined)).toBe(0);
  });
});
