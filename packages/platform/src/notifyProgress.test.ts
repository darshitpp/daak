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
});
