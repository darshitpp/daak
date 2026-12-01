import { NativeEventEmitter } from 'react-native';
import NativeDaakNotify from '@daak/rn-notify';
import type { InboxEntry } from '@daak/core';
// Deep import of a file that imports nothing. The package barrel holds the
// mobile TurboModule, and this file already reaches it through the line above.
import { safeName } from '@daak/rn-notify/js/actions';
import type { FailedSendNotice } from '@daak/rn-notify/js/actions';
import { loadNotifyPrefs } from './notify-prefs';

export const DAK_RECEIVED_CATEGORY = 'daak.received';
export const DAK_RECEIVED_ACTIONS = ['daak.open', 'daak.share', 'daak.folder'] as const;
export type NotifyAction = (typeof DAK_RECEIVED_ACTIONS)[number];

/**
 * R37: the ids actually INSTALLED as buttons on the received category.
 *
 * "daak.folder" stays in DAK_RECEIVED_ACTIONS -- the vocabulary is frozen --
 * but it is withheld here because "reveal" has no implementation on either
 * platform, so a button that does nothing is worse than no button. Both native
 * sides install from their own list and withhold it the same way; add it back
 * here, to the Kotlin actionPending list, and to the Swift actionTitles table
 * in the same commit, once reveal exists.
 */
export const DAK_REGISTERED_ACTIONS = ['daak.open', 'daak.share'] as const;

/**
 * The failed-send banner has its own category. On Android that gives it its own
 * channel ("Send failures"), so a user who mutes "Received files" still sees a
 * failure. On iOS it gives the banner only the Open button: Share needs saved
 * paths, and a failed send has none.
 */
export const DAK_FAILED_CATEGORY = 'daak.failed';
export const DAK_FAILED_ACTIONS = ['daak.open'] as const;

export interface NotificationActionEvent {
  action: NotifyAction;
  /** The raw `InboxEntry` JSON the notification was posted with. */
  payload: string;
}

const EVENT = 'DaakNotifyEvent';

/**
 * Asks for the OS notification permission and installs the received category.
 *
 * Returns whether notifications may be posted, but a `false` is an ORDINARY
 * answer, not an error (R36): the inbox is the source of truth, so a denied
 * permission costs the user a banner, never a transfer. A module that cannot
 * ask at all (no foreground activity to prompt from) rejects, which is also
 * just `false` here -- startup must not die on it.
 *
 * `known` is an answer this process has ALREADY been given. Passing it skips
 * the ask and installs the categories anyway. That exists because a first
 * launch asks twice otherwise: the Permissions screen's alerts row calls this
 * when the user taps it, and startup calls it again moments later -- and on
 * Android POST_NOTIFICATIONS is a runtime permission that shows a system
 * prompt on every ask, so the user gets two prompts for one decision. iOS
 * would silently no-op the second, which is worse in a different way: the
 * screen's re-ask would then be unable to show anything at all.
 *
 * Categories are still installed on the known path: the category is not the
 * permission, and it has to exist before any banner is posted even when the
 * answer arrived earlier.
 */
export async function initNotifications(known?: boolean): Promise<boolean> {
  const granted =
    known ?? (await NativeDaakNotify.requestPermission().catch(() => false));
  // Registered even when denied: the category is not the permission, and a
  // user who grants later must not need a reinstall to get working actions.
  // Also caught, for the same reason: a category install that rejects would
  // reject startEngine, and no notification detail may take down app startup
  // (R36, which is not permission-specific).
  await NativeDaakNotify.registerCategories(
    JSON.stringify([
      { id: DAK_RECEIVED_CATEGORY, actions: DAK_REGISTERED_ACTIONS },
      { id: DAK_FAILED_CATEGORY, actions: DAK_FAILED_ACTIONS },
    ]),
  ).catch(() => false);
  return granted;
}

/**
 * Posts the "received" banner. Never throws (R36): the caller is the engine's
 * `inbox.received` handler, and an unhandled rejection there would take down a
 * process the user is receiving a file into. A dropped post is warned so it is
 * at least visible.
 * Reads the arrival preference first. "Arrival" off posts nothing.
 *
 * `text` is the folder text (`receivedText` in @daak/rn-notify). The host makes
 * it from the event entry before the move. Without it the banner says `Daak`
 * and the summary, as before.
 */
export async function notifyReceived(
  entry: InboxEntry,
  text?: { title: string; body: string } | null,
  /**
   * `thread` groups the posts of one share on iOS. `thumbnailPath` is a file
   * in `<caches>/thumbs` (`notificationThumb`). It goes in the payload, and
   * the iOS module copies it to the App Group for the content extension.
   */
  options?: { key?: string; silent?: boolean; thread?: string; thumbnailPath?: string | null },
): Promise<void> {
  // `loadNotifyPrefs` never rejects. A pref that is off posts nothing, which
  // costs a banner and never a transfer (R36). The OS permission is a second,
  // independent fact: the native `post` resolves without a banner when the OS
  // denies it, so JS does not read the grant here.
  const prefs = await loadNotifyPrefs();
  if (!prefs.arrival) return;
  const key = options?.key ?? entry.payloadId;
  await NativeDaakNotify.post(
    key,
    text?.title ?? 'Daak',
    text?.body ?? safeName(entry.summary),
    DAK_RECEIVED_CATEGORY,
    JSON.stringify(options?.thumbnailPath ? { ...entry, thumbnailPath: options.thumbnailPath } : entry),
    options?.silent ?? false,
    options?.thread ?? '',
  ).catch(() => {
    // A fixed text. The key names a peer and a share, and the error can hold more.
    console.warn('daak: a received notification was not posted');
  });
}

/**
 * True when the iOS build has the App Group. The notification content extension
 * reads the thumbnail from the App Group only. A free-team build has no App
 * Group, so a decode there is wasted work. iOS only: Android does not implement
 * the method. A missing method or a rejection gives false. Never throws.
 */
export async function notificationThumbsAvailable(): Promise<boolean> {
  try {
    return (await NativeDaakNotify.hasAppGroup?.()) === true;
  } catch {
    return false;
  }
}

/**
 * Posts the banner for a send that ended in a failure. Never throws, for the
 * reason `notifyReceived` gives.
 *
 * It uses the same native post as a received banner, with its own category
 * (`DAK_FAILED_CATEGORY`). iOS installs no `willPresent`, so the banner does not
 * show while the app is in front (apps/mobile/ios/Daak/DaakNotificationDelegate.swift).
 * The payload names the device, so a tap opens the thread of that device
 * (`peerOfPayload` in apps/mobile). The category has no Share button. The arrival preference does not apply: this is not an arrival.
 */
export async function notifyFailedSend(notice: FailedSendNotice): Promise<void> {
  const id = `failed:${notice.transferId}`;
  await NativeDaakNotify.post(
    id,
    notice.title,
    notice.body,
    DAK_FAILED_CATEGORY,
    JSON.stringify({ transferId: notice.transferId, peerDeviceId: notice.peerDeviceId }),
    false,
    '',
  ).catch((err: unknown) => {
    console.warn(`daak: no notification for ${id}: ${String(err)}`);
  });
}

/**
 * R33: the ONLY thing a notification action may do is reach one of these three
 * injected capabilities. `present` is the app's binding for `presentShare` --
 * the OS share sheet -- so there is deliberately no transport, no crypto and
 * no outbox import in this file: a second send path has nowhere to live.
 * `daak.share` is outbound-from-the-device, so the sheet is the correct end of
 * it; the engine's outbox owns sending and a notification action is not one.
 */
export interface NotificationActionHandlers {
  present: (request: { text?: string; urls?: string[]; mime?: string }) => Promise<void>;
  reveal: (path: string) => void;
  open: (payload: string) => void;
}

function parseEntry(payload: string): Partial<InboxEntry> | undefined {
  try {
    const parsed: unknown = JSON.parse(payload || '{}');
    return typeof parsed === 'object' && parsed !== null ? (parsed as Partial<InboxEntry>) : undefined;
  } catch {
    return undefined;
  }
}

export function handleNotificationAction(
  event: NotificationActionEvent,
  handlers: NotificationActionHandlers,
): void {
  const entry = parseEntry(event.payload);
  const paths = entry?.savedPaths ?? [];
  if (event.action === 'daak.share') {
    // Nothing to share is not an error worth a sheet: the entry saved no files.
    if (paths.length > 0) void handlers.present({ urls: paths });
  } else if (event.action === 'daak.folder') {
    // Revealing an empty path would open "Files" at nothing; leave it alone.
    if (paths.length > 0) handlers.reveal(paths[0]);
  } else if (event.action === 'daak.open') {
    handlers.open(event.payload);
  }
}

export function onNotificationAction(cb: (event: NotificationActionEvent) => void): () => void {
  // `NativeEventEmitter` needs the module only to pair its own add/remove
  // listener bookkeeping; the Spec declares both, so no cast is needed here.
  const emitter = new NativeEventEmitter(NativeDaakNotify);
  const sub = emitter.addListener(EVENT, cb);
  // A notification is the one event that can be tapped with NO listener: the
  // app was killed, or JS has not booted. RCTEventEmitter drops those, so the
  // native side stashes the last one and it is drained here.
  void NativeDaakNotify.consumePendingAction().then((raw) => {
    if (!raw) return;
    try {
      cb(JSON.parse(raw) as NotificationActionEvent);
    } catch {
      /* a corrupt stash must not break the subscription */
    }
  });
  return () => sub.remove();
}
