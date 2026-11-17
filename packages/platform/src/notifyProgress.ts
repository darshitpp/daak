import type { DaakEvent } from '@daak/core';

/** The names that the transfer notification shows. A peer supplies both. */
export interface TransferNames {
  deviceName: string;
  fileName: string;
}

export interface TransferProgressDeps {
  /** One lookup for each transfer. A rejection gives empty names. */
  describe(transferId: string): Promise<TransferNames>;
  /** One call for each progress event. The native side passes one each second. */
  onProgress(
    transferId: string,
    deviceName: string,
    fileName: string,
    bytesDone: number,
    bytesTotal: number,
  ): void;
}

/**
 * Adds the device name and the file name to each `transfer.progress` event.
 *
 * The progress event has no names, so one lookup for each transfer gets them.
 * While the lookup runs, the newest progress waits. It goes out when the
 * answer comes. `transfer.done` and `transfer.failed` forget the transfer.
 * The native side cleans the names (bidi marks, control characters, length).
 */
export function createTransferProgress(deps: TransferProgressDeps): (e: DaakEvent) => void {
  // `null` holds a transfer whose lookup has not answered yet.
  const names = new Map<string, TransferNames | null>();
  const waiting = new Map<string, { done: number; total: number }>();
  const send = (id: string, n: TransferNames, done: number, total: number) =>
    deps.onProgress(id, n.deviceName, n.fileName, done, total);
  return (e) => {
    if (e.type === 'transfer.progress') {
      const id = e.transferId;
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
        .catch((): TransferNames => ({ deviceName: '', fileName: '' }))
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
    }
  };
}
