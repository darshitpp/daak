import type { DaakEngine, InboxEntry } from '@daak/core';
import { presentShare } from '@daak/platform';

import { recordNotificationGrant, startEngine, wireNotificationActions } from '../bootstrap';

// @daak/rn-notify only reaches this file through the real notify.ts below, and
// getEnforcing throws under Jest. Nothing calls it: onNotificationAction is
// mocked, so the real file is loaded for exactly one exported function.
jest.mock('@daak/rn-notify', () => ({ default: {} }));

// The real notify.ts imports ./notify-prefs, which imports ./securestore. That
// reaches @daak/rn-securestore, whose getEnforcing throws under Jest for the
// same reason as @daak/rn-notify above. Nothing here calls it.
jest.mock('@daak/rn-securestore', () => ({
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => true),
    remove: jest.fn(async () => true),
  },
}));

// handleNotificationAction is taken from the REAL platform file: it is the R33
// guard, and a test that mocks the very function it exists to police is worth
// nothing. The relative path is needed because jest.requireActual on
// @daak/platform loads the barrel, which reaches @daak/core -> cbor-x (ESM).
// handleNotificationAction touches no native module, so the file loads fine.
type NotifyModule = typeof import('../../../../packages/platform/src/notify');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const notifyModule: NotifyModule = require('../../../../packages/platform/src/notify');

jest.mock('@daak/platform', () => {
  const real = jest.requireActual('../../../../packages/platform/src/notify') as NotifyModule;
  return {
    createEngine: () => require('@daak/ui').fakeEngine(),
    consumePendingShare: jest.fn(async () => []),
    consumeIntentSends: jest.fn(async () => []),
    syncShortcutTargets: jest.fn(async () => {}),
    presentShare: jest.fn(async () => {}),
    initNotifications: jest.fn(async () => true),
    // Task 10: startEngine also books the first background slot. Absent from
    // this mock the suite dies on an undefined function, not on a behaviour.
    initBackgroundSync: jest.fn(async () => {}),
    finishTransferForeground: jest.fn(),
    notifyReceived: jest.fn(async () => {}),
    // Final review 3: the iOS thumbnail gate reads the preference and the App
    // Group first. Each test that needs another answer sets it.
    loadNotifyPrefs: jest.fn(async () => ({ arrival: true })),
    notificationThumbsAvailable: jest.fn(async () => true),
    // R42: the inbox route is reached from the SAME subscription as
    // notifyReceived, so this mock has to answer it or the handler dies.
    routeInboxEntry: jest.fn(async () => {}),
    // R42p: the move runs on the same inbox.received branch.
    relocateReceivedFiles: jest.fn(async () => undefined),
    realReceiveDeps: { clipboard: { setString: jest.fn(async () => true) } },
    onNotificationAction: jest.fn(() => () => {}),
    handleNotificationAction: real.handleNotificationAction,
    createBatchDriver: jest.fn(() => ({ start: jest.fn(), onEvent: jest.fn(), retry: jest.fn(), stop: jest.fn(), status: jest.fn(() => null), resume: jest.fn(async () => {}), dispose: jest.fn() })),
  };
});

// Task 3: the notification thumbnail. The real reader needs the engine and a
// native decode, so the test gives the answer.
jest.mock('@daak/platform/src/thumbnail', () => ({ notificationThumb: jest.fn(async () => null) }));
const thumbModule = jest.mocked(require('@daak/platform/src/thumbnail'));

const platform = jest.mocked(require('@daak/platform'));
const { engine } = require('../bootstrap') as { engine: DaakEngine };
const on = jest.spyOn(engine, 'on');

const entry: InboxEntry = {
  payloadId: 'p1',
  transferId: 't1',
  peerDeviceId: 'd1',
  kind: 'media',
  itemCount: 1,
  summary: 'movie.mov',
  receivedAt: 1,
  savedPaths: ['/tmp/movie.mov'],
};

/** The callback the module handed to onNotificationAction. */
function tapped(): (e: { action: string; payload: string }) => void {
  return platform.onNotificationAction.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  // The recorded answer is MODULE state on purpose -- it has to outlive a
  // single call for startup to reuse it. So it has to be cleared explicitly,
  // or the two tests below would pass or fail depending on their order.
  // undefined is the first-launch truth: the user has answered nothing yet.
  recordNotificationGrant(undefined);
});

describe('startEngine notifications', () => {
  it('asks for the notification permission on start', async () => {
    on.mockReturnValue(jest.fn());
    await startEngine();
    expect(platform.initNotifications).toHaveBeenCalledTimes(1);
  });

  it('posts a banner for every inbox.received event', async () => {
    on.mockReturnValue(jest.fn());
    await startEngine();
    on.mock.calls[0][0]({ type: 'inbox.received', payload: entry });
    // The banner is posted AFTER the thumbnail gate and the download-folder
    // move, so the post is some async hops behind the event. Let the queue drain.
    await new Promise((r) => setTimeout(r, 0));
    // A loose entry has no folder text (Task 12), so the second argument is null.
    expect(platform.notifyReceived).toHaveBeenCalledWith(entry, null);
  });

  // Task 3: always on. iOS copies the thumbnail to the App Group for the
  // content extension. It is made BEFORE the move: after a move to Photos the
  // file is outside the makeThumbnail roots.
  it('an iOS banner carries the thumbnail of a received photo, made before the move', async () => {
    const order: string[] = [];
    thumbModule.notificationThumb.mockImplementationOnce(async () => {
      order.push('thumb');
      return 'file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg';
    });
    platform.relocateReceivedFiles.mockImplementationOnce(async () => {
      order.push('move');
      return undefined;
    });
    on.mockReturnValue(jest.fn());
    await startEngine();
    on.mock.calls[0][0]({ type: 'inbox.received', payload: entry });
    await new Promise((r) => setTimeout(r, 0));
    // The first argument reads through the engine (final review 3: one
    // devices() read for the thumbnail and the share line).
    const [reads, given] = thumbModule.notificationThumb.mock.calls[0];
    expect(given).toBe(entry);
    const listThread = jest.spyOn(engine, 'listThread');
    await reads.listThread('d1', { limit: 200 });
    expect(listThread).toHaveBeenCalledWith('d1', { limit: 200 });
    listThread.mockRestore();
    expect(order).toEqual(['thumb', 'move']);
    expect(platform.notifyReceived).toHaveBeenCalledWith(entry, null, {
      thumbnailPath: 'file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg',
    });
  });

  // Final review 3: "Arrival" off posts no banner. So the decode must not run.
  it('an iOS receive with the arrival preference off makes no thumbnail, and the move runs', async () => {
    platform.loadNotifyPrefs.mockResolvedValueOnce({ arrival: false });
    on.mockReturnValue(jest.fn());
    await startEngine();
    on.mock.calls[0][0]({ type: 'inbox.received', payload: entry });
    await new Promise((r) => setTimeout(r, 0));
    expect(thumbModule.notificationThumb).not.toHaveBeenCalled();
    expect(platform.notificationThumbsAvailable).not.toHaveBeenCalled();
    expect(platform.relocateReceivedFiles).toHaveBeenCalledTimes(1);
  });

  // Final review 3: the free-team .ipa has no App Group, so the content
  // extension cannot read a thumbnail. The decode must not run there.
  it('an iOS build with no App Group makes no thumbnail, and the banner still posts', async () => {
    platform.notificationThumbsAvailable.mockResolvedValueOnce(false);
    on.mockReturnValue(jest.fn());
    await startEngine();
    on.mock.calls[0][0]({ type: 'inbox.received', payload: entry });
    await new Promise((r) => setTimeout(r, 0));
    expect(thumbModule.notificationThumb).not.toHaveBeenCalled();
    expect(platform.notifyReceived).toHaveBeenCalledWith(entry, null);
  });

  // Final review 3: the thumbnail and the share line read devices() once.
  it('a shared iOS entry reads devices once for the thumbnail and the sender name', async () => {
    const devices = jest.spyOn(engine, 'devices');
    thumbModule.notificationThumb.mockImplementationOnce(async (reads: { devices(): Promise<unknown> }) => {
      await reads.devices();
      return null;
    });
    on.mockReturnValue(jest.fn());
    await startEngine();
    devices.mockClear();
    on.mock.calls[0][0]({ type: 'inbox.received', payload: { ...entry, share: 'ab'.repeat(16), batch: '1/2' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(thumbModule.notificationThumb).toHaveBeenCalledTimes(1);
    expect(devices).toHaveBeenCalledTimes(1);
    devices.mockRestore();
  });

  it('Android makes no JS thumbnail: the native module decodes savedPaths', async () => {
    const { Platform } = require('react-native');
    const os = Platform.OS;
    Platform.OS = 'android';
    try {
      on.mockReturnValue(jest.fn());
      await startEngine();
      on.mock.calls[0][0]({ type: 'inbox.received', payload: entry });
      await new Promise((r) => setTimeout(r, 0));
      expect(thumbModule.notificationThumb).not.toHaveBeenCalled();
      expect(platform.notifyReceived).toHaveBeenCalledWith(entry, null);
    } finally {
      Platform.OS = os;
    }
  });

  it('ignores every other engine event', async () => {
    on.mockReturnValue(jest.fn());
    await startEngine();
    on.mock.calls[0][0]({ type: 'transfer.done', transferId: 't1' });
    expect(platform.notifyReceived).not.toHaveBeenCalled();
  });

  // R36: a denied permission is an ordinary answer. startEngine calls this, so a
  // throw here would take down app startup and with it the receive path.
  it('does not throw when the permission is denied (R36)', async () => {
    platform.initNotifications.mockResolvedValueOnce(false);
    on.mockReturnValue(jest.fn());
    await expect(startEngine()).resolves.toBeUndefined();
  });

  // A first launch asks twice otherwise: the Permissions screen's alerts row
  // asks when tapped, and startup asks again moments later. On Android
  // POST_NOTIFICATIONS shows a system prompt on EVERY ask, so the user gets two
  // prompts for one decision. Recording the answer and passing it back is what
  // makes the ask happen exactly once.
  it('reuses an answer already recorded instead of asking the OS again', async () => {
    on.mockReturnValue(jest.fn());
    recordNotificationGrant(true);
    await startEngine();
    expect(platform.initNotifications).toHaveBeenCalledWith(true);
  });

  // undefined means "the user has not answered yet", so startup still asks.
  // Collapsing the two would strand every first launch with no banner.
  it('asks when no answer has been recorded yet', async () => {
    on.mockReturnValue(jest.fn());
    await startEngine();
    expect(platform.initNotifications).toHaveBeenCalledWith(undefined);
  });
});

// R33, at the one place the app binds the handler. presentShare is the app's
// EXISTING share-sheet binding, so a tapped daak.share is the same sheet every
// other share uses -- there is no second transport to regress into, because
// bootstrap imports none. handleNotificationAction's own behaviour is pinned in
// packages/platform/src/notify.test.ts.
describe('wireNotificationActions', () => {
  it('routes daak.share to presentShare, the one existing sheet binding', () => {
    wireNotificationActions(jest.fn(), jest.fn());
    tapped()({ action: 'daak.share', payload: JSON.stringify(entry) });
    expect(presentShare).toHaveBeenCalledWith({ urls: ['/tmp/movie.mov'] });
  });

  it('never touches the engine for any action', () => {
    const send = jest.spyOn(engine, 'send');
    const reveal = jest.fn();
    const open = jest.fn();
    wireNotificationActions(reveal, open);
    for (const action of ['daak.open', 'daak.share', 'daak.folder']) {
      tapped()({ action, payload: JSON.stringify(entry) });
    }
    // The outbox is the ONLY send path. If a notification action could enqueue
    // or send, this fails.
    expect(send).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledWith('/tmp/movie.mov');
    expect(open).toHaveBeenCalledWith(JSON.stringify(entry));
  });

  it('returns the unsubscribe from the subscription', () => {
    const off = jest.fn();
    platform.onNotificationAction.mockReturnValueOnce(off);
    expect(wireNotificationActions(jest.fn(), jest.fn())).toBe(off);
  });
});

describe('handleNotificationAction (the real one, through the app binding)', () => {
  it('does not open an empty sheet for an entry that saved no files', () => {
    const present = jest.fn(async () => {});
    const reveal = jest.fn();
    notifyModule.handleNotificationAction(
      { action: 'daak.share', payload: JSON.stringify({ ...entry, kind: 'text', savedPaths: [] }) },
      { present, reveal, open: jest.fn() },
    );
    expect(present).not.toHaveBeenCalled();
  });
});
