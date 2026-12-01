import type { DaakEvent } from '@daak/core';

export type TransferDirection = 'in' | 'out';

/**
 * The title of the transfer notification. `null` means that no transfer runs.
 *
 * The Kotlin mirror is `NotifyTitle` in modules/rn-bgsched. The two functions
 * must give the same strings. Each side has a test for the 4 cases.
 */
export function titleFor(sending: boolean, receiving: boolean): string | null {
  if (sending && receiving) return 'Sending and receiving';
  if (sending) return 'Sending';
  if (receiving) return 'Receiving';
  return null;
}

export interface TransferTitleDeps {
  /** The direction of one running transfer. The engine row holds it. */
  direction(transferId: string): Promise<TransferDirection>;
  /** Called only when the title changes. `null` means that no transfer runs. */
  onTitle(title: string | null): void;
}

/**
 * Tracks the running transfers and reports each change of the title.
 *
 * The first `transfer.progress` of a transfer starts it. `transfer.done` and
 * `transfer.failed` end it. The progress event has no direction, so one
 * lookup for each transfer gets it. A lookup that fails counts as a send: a
 * receive always writes its row before its first chunk, and a direct send may
 * have no row.
 *
 * A transfer that ends without a terminal event stays in the set. That leaves a
 * stale notification, not a lost send: the outbox retries.
 *
 * `forget(id)` ends a transfer that the user stopped in the app.
 * `Engine::cancel` sends no event, so the cancel wrapper in
 * `apps/mobile/src/bootstrap.ts` calls it. A canceled row is never re-armed,
 * so a late `transfer.progress` of a forgotten id is ignored.
 */
export type TransferTracker = ((e: DaakEvent) => void) & { forget(transferId: string): void };

export function createTransferTitle(deps: TransferTitleDeps): TransferTracker {
  // `null` holds a transfer whose direction lookup has not answered yet.
  const running = new Map<string, TransferDirection | null>();
  const forgotten = new Set<string>();
  let shown: string | null = null;
  const show = () => {
    const dirs = [...running.values()];
    const next = titleFor(dirs.includes('out'), dirs.includes('in'));
    if (next === shown) return;
    shown = next;
    deps.onTitle(next);
  };
  const forget = (transferId: string) => {
    forgotten.add(transferId);
    if (running.delete(transferId)) show();
  };
  const track = (e: DaakEvent) => {
    if (e.type === 'transfer.progress' && forgotten.has(e.transferId)) return;
    if (e.type === 'transfer.progress' && !running.has(e.transferId)) {
      const id = e.transferId;
      running.set(id, null);
      void deps
        .direction(id)
        .catch((): TransferDirection => 'out')
        .then((dir) => {
          // The transfer ended before the answer came. Do not start it again.
          if (!running.has(id)) return;
          running.set(id, dir);
          show();
        });
    }
    if ((e.type === 'transfer.done' || e.type === 'transfer.failed') && running.delete(e.transferId)) {
      show();
    }
  };
  return Object.assign(track, { forget });
}
