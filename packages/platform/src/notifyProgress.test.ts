import { describe, expect, it, vi } from 'vitest';
import { createTransferProgress, type TransferNames } from './notifyProgress';

const flush = () => new Promise((r) => setTimeout(r, 0));

const progress = (transferId: string, bytesDone: number, bytesTotal = 100) =>
  ({ type: 'transfer.progress', transferId, bytesDone, bytesTotal }) as const;

describe('createTransferProgress', () => {
  const setup = (names: Record<string, TransferNames>) => {
    const onProgress = vi.fn();
    const describeTransfer = vi.fn(async (id: string) => {
      const n = names[id];
      if (!n) throw new Error('no row');
      return n;
    });
    const track = createTransferProgress({ describe: describeTransfer, onProgress });
    return { track, onProgress, describeTransfer };
  };

  it('sends each progress with the names of its transfer', async () => {
    const { track, onProgress } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg' } });
    track(progress('t1', 10));
    await flush();
    track(progress('t1', 20));
    expect(onProgress.mock.calls).toEqual([
      ['t1', 'Pixel', 'a.jpg', 10, 100],
      ['t1', 'Pixel', 'a.jpg', 20, 100],
    ]);
  });

  it('looks up the names once for each transfer', async () => {
    const { track, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg' } });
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
    expect(onProgress).toHaveBeenLastCalledWith('t9', '', '', 5, 100);
  });

  it('forgets a transfer when it ends', async () => {
    const { track, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg' } });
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
    const { track, onProgress, describeTransfer } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg' } });
    track(progress('t1', 10));
    await flush();
    track.forget('t1');
    track(progress('t1', 20));
    await flush();
    expect(onProgress.mock.calls).toEqual([['t1', 'Pixel', 'a.jpg', 10, 100]]);
    expect(describeTransfer).toHaveBeenCalledTimes(1);
  });

  it('forgetting an unknown id is a no-op', async () => {
    const { track, onProgress } = setup({ t1: { deviceName: 'Pixel', fileName: 'a.jpg' } });
    track.forget('nobody');
    track(progress('t1', 10));
    await flush();
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("stopping one of two transfers keeps the other's title", async () => {
    const { track, onProgress } = setup({
      a: { deviceName: 'Pixel', fileName: 'a.jpg' },
      b: { deviceName: 'Mac', fileName: 'b.jpg' },
    });
    track(progress('a', 10));
    track(progress('b', 10));
    await flush();
    track.forget('a');
    track(progress('a', 20));
    track(progress('b', 20));
    expect(onProgress).toHaveBeenLastCalledWith('b', 'Mac', 'b.jpg', 20, 100);
    expect(onProgress.mock.calls.filter((c) => c[0] === 'a')).toHaveLength(1);
  });
});
