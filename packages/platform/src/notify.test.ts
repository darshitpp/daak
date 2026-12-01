import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@daak/rn-notify', () => ({
  default: {
    requestPermission: vi.fn(async () => true),
    registerCategories: vi.fn(async () => {}),
    post: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    consumePendingAction: vi.fn(async () => ''),
    addListener: vi.fn(),
    removeListeners: vi.fn(),
  },
}));

vi.mock('./notify-prefs', () => ({
  loadNotifyPrefs: vi.fn(async () => ({ arrival: true })),
}));

import NativeDaakNotify from '@daak/rn-notify';
import type { InboxEntry } from '@daak/core';
import {
  DAK_REGISTERED_ACTIONS,
  DAK_RECEIVED_ACTIONS,
  DAK_RECEIVED_CATEGORY,
  DAK_FAILED_ACTIONS,
  DAK_FAILED_CATEGORY,
  handleNotificationAction,
  initNotifications,
  notifyFailedSend,
  notifyReceived,
  notificationThumbsAvailable,
  onNotificationAction,
} from './notify';

import { loadNotifyPrefs } from './notify-prefs';

const native = vi.mocked(NativeDaakNotify);
const prefs = vi.mocked(loadNotifyPrefs);

const entry: InboxEntry = {
  payloadId: 'p1',
  transferId: 't1',
  peerDeviceId: 'd1',
  kind: 'media',
  itemCount: 2,
  summary: 'movie.mov + 1 more',
  receivedAt: 1,
  savedPaths: ['/tmp/movie.mov'],
};

beforeEach(() => {
  vi.clearAllMocks();
  native.requestPermission.mockResolvedValue(true);
  native.registerCategories.mockResolvedValue(undefined);
  native.post.mockResolvedValue(undefined);
  native.consumePendingAction.mockResolvedValue('');
  prefs.mockResolvedValue({ arrival: true });
});

describe('notifyReceived', () => {
  it('notifyReceived passes options.key and options.silent to the native post', async () => {
    await notifyReceived(entry, null, { key: 'batch:abc', silent: true });
    expect(native.post).toHaveBeenCalledWith(
      'batch:abc',
      'Daak',
      'movie.mov + 1 more',
      DAK_RECEIVED_CATEGORY,
      JSON.stringify(entry),
      true,
      '',
    );
  });

  // D1: iOS groups the notifications of one share by the thread identifier.
  it('notifyReceived puts options.thumbnailPath in the payload, and no key without it', async () => {
    await notifyReceived(entry, null, { thumbnailPath: 'file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg' });
    expect(JSON.parse(native.post.mock.calls[0]?.[4] as string).thumbnailPath).toBe(
      'file:///c/thumbs/0123456789abcdef0123456789abcdef.jpg',
    );
    await notifyReceived(entry, null, { thumbnailPath: null });
    expect(JSON.parse(native.post.mock.calls[1]?.[4] as string)).not.toHaveProperty('thumbnailPath');
  });

  it('notifyReceived passes options.thread as the seventh argument', async () => {
    await notifyReceived(entry, null, { key: 'share:abc', silent: true, thread: 'share:abc' });
    expect(native.post.mock.calls[0]?.[6]).toBe('share:abc');
  });

  it('without options the call is unchanged (id is payloadId, silent false)', async () => {
    await notifyReceived(entry);
    expect(native.post.mock.calls[0]?.[0]).toBe('p1');
    expect(native.post.mock.calls[0]?.[5]).toBe(false);
  });

  it('the early return when arrival is off still skips the post, with options', async () => {
    prefs.mockResolvedValue({ arrival: false });
    await notifyReceived(entry, null, { key: 'k', silent: true });
    expect(native.post).not.toHaveBeenCalled();
  });

  it('posts under the received category with a JSON payload', async () => {
    await notifyReceived(entry);
    expect(native.post).toHaveBeenCalledWith(
      'p1',
      'Daak',
      'movie.mov + 1 more',
      DAK_RECEIVED_CATEGORY,
      JSON.stringify(entry),
      false,
      '',
    );
  });

  // Task 12: the host gives the folder text. The payload stays the entry.
  it('posts the text that the host gives for a folder', async () => {
    await notifyReceived(entry, { title: 'Received a folder', body: 'album · 12 files' });
    expect(native.post).toHaveBeenCalledWith(
      'p1',
      'Received a folder',
      'album · 12 files',
      DAK_RECEIVED_CATEGORY,
      JSON.stringify(entry),
      false,
      '',
    );
  });

  it('cleans the summary of a peer in the fallback body', async () => {
    await notifyReceived({ ...entry, summary: 'a\nb\u202E\u200B' });
    expect(native.post).toHaveBeenCalledWith('p1', 'Daak', 'a b', DAK_RECEIVED_CATEGORY, expect.any(String), false, '');
  });

  it('posts nothing when the arrival preference is off', async () => {
    prefs.mockResolvedValue({ arrival: false });
    await notifyReceived(entry);
    expect(native.post).not.toHaveBeenCalled();
  });

  // The pref store never rejects, but the OS may deny the permission. The
  // native post resolves without a banner in that case, and JS still calls it.
  it('still calls post when the preference is on and the OS denied the grant', async () => {
    native.requestPermission.mockResolvedValue(false);
    await notifyReceived(entry);
    expect(native.post).toHaveBeenCalledTimes(1);
  });

  it('does not throw when the native post rejects', async () => {
    native.post.mockRejectedValue(new Error('E_NOTIFY'));
    await expect(notifyReceived(entry)).resolves.toBeUndefined();
  });
});

describe('initNotifications', () => {
  it('registers the received category with its registered action ids', async () => {
    await initNotifications();
    expect(native.registerCategories).toHaveBeenCalledWith(
      JSON.stringify([
        { id: DAK_RECEIVED_CATEGORY, actions: DAK_REGISTERED_ACTIONS },
        { id: DAK_FAILED_CATEGORY, actions: DAK_FAILED_ACTIONS },
      ]),
    );
    expect(DAK_FAILED_CATEGORY).toBe('daak.failed');
    expect(DAK_FAILED_ACTIONS).toEqual(['daak.open']);
  });

  it('reports the runtime-permission answer', async () => {
    native.requestPermission.mockResolvedValue(false);
    await expect(initNotifications()).resolves.toBe(false);
  });

  // R36: on API 33+ POST_NOTIFICATIONS is a RUNTIME permission, so `false` is
  // an ordinary answer, not an error. The categories still have to be
  // registered so a later grant works, and nothing here may throw: a denied
  // permission that took down startup would take the receive path with it.
  it('still registers categories when permission is denied (R36)', async () => {
    native.requestPermission.mockResolvedValue(false);
    await expect(initNotifications()).resolves.toBe(false);
    expect(native.registerCategories).toHaveBeenCalledTimes(1);
  });

  // A module that cannot ask at all (no foreground activity) rejects rather
  // than answering. That is not a startup crash either.
  it('does not throw when the permission request itself rejects', async () => {
    native.requestPermission.mockRejectedValue(new Error('E_NO_ACTIVITY'));
    await expect(initNotifications()).resolves.toBe(false);
  });

  // R36 applies to registration, not just the permission: a category install
  // that rejects must not reject startEngine, or app startup dies on a
  // notification detail and takes the receive path with it.
  it('does not throw when registerCategories rejects', async () => {
    native.registerCategories.mockRejectedValue(new Error('E_NOTIFY'));
    await expect(initNotifications()).resolves.toBe(true);
    await expect(native.registerCategories.mock.results[0].value).rejects.toThrow('E_NOTIFY');
  });

  // R37: the INSTALLED category omits daak.folder (reveal is unimplemented on
  // both platforms) while the frozen id vocabulary keeps it.
  it('registers only the actions that have a working handler (R37)', async () => {
    await initNotifications();
    expect(native.registerCategories).toHaveBeenCalledWith(
      JSON.stringify([
        { id: DAK_RECEIVED_CATEGORY, actions: DAK_REGISTERED_ACTIONS },
        { id: DAK_FAILED_CATEGORY, actions: DAK_FAILED_ACTIONS },
      ]),
    );
    expect(DAK_REGISTERED_ACTIONS).toEqual(['daak.open', 'daak.share']);
    expect(DAK_RECEIVED_ACTIONS).toContain('daak.folder');
  });

  // A first launch would otherwise ask twice -- the Permissions screen's row,
  // then startup -- and POST_NOTIFICATIONS shows a system prompt on every ask
  // on Android. Reusing the recorded answer is what makes it one ask.
  it('does not ask the OS again when the answer is already known', async () => {
    await expect(initNotifications(true)).resolves.toBe(true);
    expect(native.requestPermission).not.toHaveBeenCalled();
    // The category is not the permission: it still has to exist before any
    // banner is posted, even when the answer arrived earlier.
    expect(native.registerCategories).toHaveBeenCalledTimes(1);
  });

  // A recorded DENIAL is an answer too, and is the one that must not turn into
  // a second prompt: the user already said no.
  it('honours a recorded denial without re-asking', async () => {
    await expect(initNotifications(false)).resolves.toBe(false);
    expect(native.requestPermission).not.toHaveBeenCalled();
  });

  // undefined is "not answered yet", which is the first-launch truth and the
  // only state in which asking is correct.
  it('asks when nothing is known yet', async () => {
    await initNotifications(undefined);
    expect(native.requestPermission).toHaveBeenCalledTimes(1);
  });
});

// R36 from the other end: with the permission denied the native post is a
// no-op or a rejection. The inbox is the source of truth, so a failed post is
// an observable drop, never a throw back into the engine's event handler.
describe('notifyReceived with no notification permission (R36)', () => {
  it('the warn text holds no share key', async () => {
    native.post.mockRejectedValue(new Error('denied'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await notifyReceived(entry, null, { key: 'share:peer1:' + 'ab'.repeat(16), silent: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toMatch(/share:|peer1|abab|denied/);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not throw and reports the dropped notification', async () => {
    native.post.mockRejectedValue(new Error('permission denied'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(notifyReceived(entry)).resolves.toBeUndefined();
      // A fixed text: the key can name a peer and a share, and the error can hold more.
      expect(warn).toHaveBeenCalledWith('daak: a received notification was not posted');
    } finally {
      warn.mockRestore();
    }
  });
});

// R33. The share action must be the SAME OS share sheet every other share goes
// through. The handler gets exactly one capability injection point, so a second
// send path (its own transport, its own crypto) has nowhere to live: the only
// thing it can do is call `present`.
describe('handleNotificationAction', () => {
  const handlers = () => ({ present: vi.fn(async () => {}), reveal: vi.fn(), open: vi.fn() });

  it('routes daak.share through the share sheet with the saved paths', () => {
    const h = handlers();
    handleNotificationAction({ action: 'daak.share', payload: JSON.stringify(entry) }, h);
    expect(h.present).toHaveBeenCalledWith({ urls: ['/tmp/movie.mov'] });
    expect(h.reveal).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });

  it('shares nothing rather than guessing when the payload has no files', () => {
    const h = handlers();
    handleNotificationAction(
      { action: 'daak.share', payload: JSON.stringify({ ...entry, savedPaths: null }) },
      h,
    );
    expect(h.present).not.toHaveBeenCalled();
  });

  it('hands a marker list to present unchanged, because presentShare filters', () => {
    const h = handlers();
    handleNotificationAction(
      { action: 'daak.share', payload: JSON.stringify({ ...entry, savedPaths: ['photos:ABC'] }) },
      h,
    );
    expect(h.present).toHaveBeenCalledWith({ urls: ['photos:ABC'] });
  });

  it('reveals the first saved path for daak.folder and nothing else', () => {
    const h = handlers();
    handleNotificationAction({ action: 'daak.folder', payload: JSON.stringify(entry) }, h);
    expect(h.reveal).toHaveBeenCalledWith('/tmp/movie.mov');
    expect(h.present).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });

  it('does not reveal an empty path for an entry that saved no files', () => {
    const h = handlers();
    handleNotificationAction({ action: 'daak.folder', payload: '{}' }, h);
    expect(h.reveal).not.toHaveBeenCalled();
  });

  it('hands the raw payload to the opener for daak.open', () => {
    const h = handlers();
    const payload = JSON.stringify(entry);
    handleNotificationAction({ action: 'daak.open', payload }, h);
    expect(h.open).toHaveBeenCalledWith(payload);
    expect(h.present).not.toHaveBeenCalled();
  });

  // A payload written by an older build, or truncated, is still just a string.
  // Throwing here would break the emitter's dispatch for every later action.
  it('survives an unparseable payload', () => {
    const h = handlers();
    expect(() =>
      handleNotificationAction({ action: 'daak.share', payload: 'not json' }, h),
    ).not.toThrow();
    expect(h.present).not.toHaveBeenCalled();
  });
});

describe('onNotificationAction', () => {
  it('drains an action the native side stashed while JS was dead', async () => {
    native.consumePendingAction.mockResolvedValue(
      JSON.stringify({ action: 'daak.share', payload: JSON.stringify(entry) }),
    );
    const seen: { action: string; payload: string }[] = [];
    onNotificationAction((e) => seen.push(e));
    // Deterministic: the stash arrives over a promise, so wait for the value
    // rather than counting microtask ticks.
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(native.consumePendingAction).toHaveBeenCalled();
    expect(seen).toEqual([{ action: 'daak.share', payload: JSON.stringify(entry) }]);
  });

  // A daak.folder event can still arrive (a build that registered it, a cold
  // stash from one). Withholding the button must not make the handler throw.
  it('tolerates a withheld daak.folder event', () => {
    const h = { present: vi.fn(async () => {}), reveal: vi.fn(), open: vi.fn() };
    expect(() =>
      handleNotificationAction(
        { action: 'daak.folder', payload: JSON.stringify(entry) },
        h,
      ),
    ).not.toThrow();
  });
});

describe('notifyFailedSend', () => {
  const notice = {
    transferId: '11'.repeat(16),
    peerDeviceId: 'aa'.repeat(16),
    updatedAt: 1,
    title: "Couldn't send album",
    body: 'Open Daak to try again.',
  };

  // Its own category, so the OS gives it its own channel and its own buttons. The payload names the device, so a tap opens its thread.
  it('posts with its own id and a payload that names the device', async () => {
    await notifyFailedSend(notice);
    expect(native.post).toHaveBeenCalledWith(
      `failed:${'11'.repeat(16)}`,
      "Couldn't send album",
      'Open Daak to try again.',
      DAK_FAILED_CATEGORY,
      JSON.stringify({ transferId: '11'.repeat(16), peerDeviceId: 'aa'.repeat(16) }),
      false,
      '',
    );
  });

  it('notifyFailedSend passes silent false', async () => {
    await notifyFailedSend(notice);
    expect(native.post.mock.calls[0]?.[5]).toBe(false);
  });

  it('does not throw when the native post rejects', async () => {
    native.post.mockRejectedValueOnce(new Error('denied'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(notifyFailedSend(notice)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});

// Final review 3: the iOS content extension reads the thumbnail from the App
// Group only. A free-team build has no App Group, so the host skips the decode.
describe('notificationThumbsAvailable', () => {
  type WithGroup = typeof native & { hasAppGroup?: () => Promise<boolean> };
  const mod = native as WithGroup;
  afterEach(() => {
    delete mod.hasAppGroup;
  });

  it('gives the answer of the native module', async () => {
    mod.hasAppGroup = vi.fn(async () => true);
    await expect(notificationThumbsAvailable()).resolves.toBe(true);
    mod.hasAppGroup = vi.fn(async () => false);
    await expect(notificationThumbsAvailable()).resolves.toBe(false);
  });

  it('gives false for an old native build with no method, and for a rejection', async () => {
    await expect(notificationThumbsAvailable()).resolves.toBe(false);
    mod.hasAppGroup = vi.fn(async () => {
      throw new Error('bridge');
    });
    await expect(notificationThumbsAvailable()).resolves.toBe(false);
  });
});
