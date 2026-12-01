import type { DaakEvent } from '@daak/core';
import type { TransferTracker } from './notifyTitle';

/**
 * The names that the transfer notification shows. A peer supplies both.
 * `itemCount` is the number of file items of the transfer (`fileCount`).
 */
export interface TransferNames {
  deviceName: string;
  fileName: string;
  itemCount: number;
}

/**
 * The number of file items of a transfer row. Text items do not count.
 * Daak sends text or files, never both, so a `text` transfer has 0 files and
 * every other transfer has `itemCount` files. No row gives 0.
 */
export function fileCount(row: { kind: string; itemCount: number } | undefined): number {
  if (!row || row.kind === 'text') return 0;
  return row.itemCount;
}

export interface TransferProgressDeps {
  /** One lookup for each transfer. A rejection gives empty names and 0 files. */
  describe(transferId: string): Promise<TransferNames>;
  /** One call for each progress event. The native side passes one each second. */
  onProgress(
    transferId: string,
    deviceName: string,
    fileName: string,
    bytesDone: number,
    bytesTotal: number,
    itemCount: number,
  ): void;
  /** One transfer ended or the user stopped it. Safe for an unknown id. */
  onFinish(transferId: string): void;
}

/**
 * Adds the device name, the file name and the file count to each
 * `transfer.progress` event.
 *
 * The progress event has no names, so one lookup for each transfer gets them.
 * While the lookup runs, the newest progress waits. It goes out when the
 * answer comes. `transfer.done` and `transfer.failed` forget the transfer.
 * The two terminal events and `forget` call `onFinish`.
 * The native side cleans the names (bidi marks, control characters, length).
 * `forget(id)` drops a transfer that the user stopped in the app. A late
 * progress event of a forgotten id is ignored (see `createTransferTitle`).
 */
export function createTransferProgress(deps: TransferProgressDeps): TransferTracker {
  // `null` holds a transfer whose lookup has not answered yet.
  const names = new Map<string, TransferNames | null>();
  const waiting = new Map<string, { done: number; total: number }>();
  const forgotten = new Set<string>();
  const send = (id: string, n: TransferNames, done: number, total: number) =>
    deps.onProgress(id, n.deviceName, n.fileName, done, total, n.itemCount);
  const forget = (transferId: string) => {
    forgotten.add(transferId);
    names.delete(transferId);
    waiting.delete(transferId);
    deps.onFinish(transferId);
  };
  const track = (e: DaakEvent) => {
    if (e.type === 'transfer.progress') {
      const id = e.transferId;
      if (forgotten.has(id)) return;
      const known = names.get(id);
      if (known) {
        send(id, known, e.bytesDone, e.bytesTotal);
        return;
      }
      waiting.set(id, { done: e.bytesDone, total: e.bytesTotal });
      if (known === null) return;
      names.set(id, null);
      void deps
        .describe(id)
        .catch((): TransferNames => ({ deviceName: '', fileName: '', itemCount: 0 }))
        .then((n) => {
          // The transfer ended before the answer came. Do not start it again.
          if (!names.has(id)) return;
          names.set(id, n);
          const w = waiting.get(id);
          waiting.delete(id);
          if (w) send(id, n, w.done, w.total);
        });
      return;
    }
    if (e.type === 'transfer.done' || e.type === 'transfer.failed') {
      names.delete(e.transferId);
      waiting.delete(e.transferId);
      deps.onFinish(e.transferId);
    }
  };
  return Object.assign(track, { forget });
}
