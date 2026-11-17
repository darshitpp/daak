// R42p: move a received payload's files to the folder the user chose, then tell
// the engine where they went.
//
// Its OWN module, rather than code inside src/notify.ts: that module's engine is
// a narrow NotifyEngine, and widening it to reach revoke/replaceInbox would make
// a notification module know about the filesystem.
//
// Final review 2: it has no subscription of its own. index.js gives this
// function to onDesktopNotify, and the notify handler calls it after the
// notification thumbnail step. A moved file is outside the makeThumbnail roots,
// so a move that runs first gives the banner no thumbnail. Two subscriptions
// have no fixed order. One handler has.
//
// Deep import, not the @daak/platform barrel: that barrel re-exports every
// platform module and each one resolves a TurboModule at module-eval time,
// which is the trap index.js:14-22 records in full.
import { relocateReceivedFiles } from '@daak/platform/src/fspaths';
import type { DaakEngine, InboxEntry } from '@daak/core/src/engine/types';

export function relocateInboxEntry(engine: DaakEngine, entry: InboxEntry): Promise<unknown> {
  // relocateReceivedFiles never throws: it runs on an event handler, where an
  // unhandled rejection takes the subscription and every later event with it.
  // The event entry holds the folder roots from before the move. An old
  // engine sends no roots, so its files are loose.
  return relocateReceivedFiles(engine, {
    ...entry,
    groupRoots: entry.groupRoots ?? [],
  });
}
