import { describe, expect, it } from 'vitest';
import { planNotifyAction, applyNotifyAction, notifyInboxEntry } from '../src/notify';
import type { NotifyEngine, NotifyHost } from '../src/notify';
import type { DaakEvent, InboxEntry } from '@daak/core/src/engine/types';
import { notificationThumb } from '@daak/platform/src/thumbnail';

// The host records instead of doing. Nothing here touches AppKit, NativeModules
// or the DaakSystemNotify TurboModule: the decision (planNotifyAction) is a pure
// function and the effects are behind NotifyHost, which is the split
// src/tray-action.ts already uses for the same reason -- it is what lets this
// suite run under plain vitest with no RN import in the module under test.
function recorder() {
  const calls: string[] = [];
  const host: NotifyHost = {
    openDashboard() {
      calls.push('open-dashboard');
    },
  };
  return { calls, host };
}

// A REAL InboxEntry, all eight fields, no cast. InboxEntry has no optional
// field (packages/core/src/engine/types.ts:11-26), so a partial fixture would
// need an `as any` to compile -- which is how the plan's own tests ended up
// hiding engine fields from the type checker.
function entry(fields: Partial<InboxEntry> = {}): InboxEntry {
  return {
    payloadId: 'p1',
    transferId: 't1',
    peerDeviceId: '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
    kind: 'media',
    itemCount: 1,
    summary: 'a.txt',
    receivedAt: 1_700_000_000_000,
    savedPaths: ['/tmp/daak/a.txt'],
    ...fields,
  };
}

// The 2 list reads that the failed-send notice makes. These tests send no
// transfer.failed, so the lists stay empty.
const NO_ROWS = {
  devices: async () => [],
  listTransfers: async () => [],
  listThread: async () => ({ items: [] }),
};

describe('planNotifyAction', () => {
  it('maps open to the dashboard', () => {
    expect(planNotifyAction('open')).toBe('open-dashboard');
  });

  // R37 on desktop: 'share' and 'show' are WITHHELD at the native layer (see
  // modules/rn-notify/js/actions.ts inboxActions), so the centre cannot deliver
  // them. A withheld id reaching the planner anyway is a malformed event and is
  // dropped, NOT quietly aliased onto open -- opening the dashboard for a
  // payload the user did not ask to open is the wrong thing to do.
  it('drops the withheld ids rather than aliasing them onto open', () => {
    expect(planNotifyAction('share')).toBeNull();
    expect(planNotifyAction('show')).toBeNull();
  });

  // An unknown id is not silently treated as 'open'. The three ids are the
  // frozen vocabulary -- the union NotifyAction['id'] -- and only 'open' is
  // INSTALLED: macos/RNNotify.mm's daak.inbox category carries one action, the
  // one inboxActions() returns, and modules/rn-notify/test/actions.spec.ts pins
  // that parity. So an id outside the vocabulary is a malformed event, and so is
  // a withheld one; opening the dashboard for a payload the user did not name
  // is the wrong thing to do with either.
  it('rejects an id outside the frozen vocabulary', () => {
    expect(planNotifyAction('delete' as never)).toBeNull();
    expect(planNotifyAction('' as never)).toBeNull();
  });
});

describe('applyNotifyAction', () => {
  it('opens the dashboard for open', () => {
    const { calls, host } = recorder();
    applyNotifyAction('open', host);
    expect(calls).toEqual(['open-dashboard']);
  });

  // No host effect at all for anything that is not 'open'. The NotifyHost has no
  // sharePayload member any more, so there is nothing for a withheld id to
  // call: the withheld buttons are gone at the source (inboxActions) and the
  // planner agrees, so there is no empty handler left to lie.
  it('does nothing at all for the withheld ids', () => {
    const { calls, host } = recorder();
    applyNotifyAction('share', host);
    applyNotifyAction('show', host);
    expect(calls).toEqual([]);
  });

  it('does nothing at all for an id outside the vocabulary', () => {
    const { calls, host } = recorder();
    applyNotifyAction('delete' as never, host);
    expect(calls).toEqual([]);
  });
});

describe('notifyInboxEntry', () => {
  // A received payload posts a banner and nothing else: the inbox stays the
  // source of truth. The fake engine proves the only event this consumes is
  // inbox.received, so a device.discovered or a transfer.progress cannot post a
  // notification. No assertion on the banner text here -- that is
  // modules/rn-notify/test/actions.spec.ts, which owns buildNotification.
  it('posts exactly once per inbox.received event', async () => {
    const posted: InboxEntry[] = [];
    let handler: ((e: DaakEvent) => void) | undefined;
    const engine: NotifyEngine = {
      ...NO_ROWS,
      on(cb) {
        handler = cb;
        return () => {};
      },
    };
    const deps = { post: (entry: InboxEntry) => { posted.push(entry); return Promise.resolve(); } };

    const stop = notifyInboxEntry(engine, deps);
    // A real DeviceInfo, because the whole point of this event is that
    // notifyInboxEntry must ignore it. If the union field were misspelled the
    // compiler would reject the fixture rather than silently passing.
    handler?.({
      type: 'device.discovered',
      device: { deviceId: 'd1', name: 'peer', addr: '10.0.0.2' },
    });
    handler?.({ type: 'inbox.received', payload: entry({ payloadId: 'p1', itemCount: 1 }) });
    handler?.({ type: 'inbox.received', payload: entry({ payloadId: 'p2', itemCount: 2 }) });
    // deps.post is called through a resolved-promise chain so a THROW inside it
    // cannot escape the engine callback; that also defers the call by a
    // microtask, so flush before asserting.
    await Promise.resolve();
    await Promise.resolve();

    expect(posted).toHaveLength(2);
    expect(posted.map((e) => e.payloadId)).toEqual(['p1', 'p2']);
    expect(typeof stop).toBe('function');
  });

  // A rejected post must not take down the ONE engine subscription that also
  // carries pairing and transfer events (apps/mobile/src/bootstrap.ts:100 is the
  // same reasoning). Swallowed, with the dashboard still alive.
  it('survives a post that rejects', async () => {
    let handler: ((e: DaakEvent) => void) | undefined;
    const engine: NotifyEngine = {
      ...NO_ROWS,
      on(cb) {
        handler = cb;
        return () => {};
      },
    };
    const deps = { post: () => Promise.reject(new Error('no centre')) };
    notifyInboxEntry(engine, deps);
    expect(() =>
      handler?.({ type: 'inbox.received', payload: entry() }),
    ).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe('notifyInboxEntry preference', () => {
  function fakeEngine() {
    let handler: ((event: DaakEvent) => void) | undefined;
    const engine: NotifyEngine = {
      ...NO_ROWS,
      on(cb) {
        handler = cb;
        return () => {};
      },
    };
    const emit = (payload: InboxEntry) =>
      handler?.({ type: 'inbox.received', payload } as DaakEvent);
    return { engine, emit };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('posts nothing when the arrival preference is off', async () => {
    const { engine, emit } = fakeEngine();
    const posts: string[] = [];
    notifyInboxEntry(engine, {
      post: async (e) => void posts.push(e.payloadId),
      prefs: async () => ({ arrival: false }),
    });
    emit(entry());
    await flush();
    expect(posts).toEqual([]);
  });

  it('posts when the arrival preference is on', async () => {
    const { engine, emit } = fakeEngine();
    const posts: string[] = [];
    notifyInboxEntry(engine, {
      post: async (e) => void posts.push(e.payloadId),
      prefs: async () => ({ arrival: true }),
    });
    emit(entry());
    await flush();
    expect(posts).toEqual(['p1']);
  });

  it('posts when no preference reader is given', async () => {
    const { engine, emit } = fakeEngine();
    const posts: string[] = [];
    notifyInboxEntry(engine, { post: async (e) => void posts.push(e.payloadId) });
    emit(entry());
    await flush();
    expect(posts).toEqual(['p1']);
  });

  it('uses the default when the preference reader rejects', async () => {
    const { engine, emit } = fakeEngine();
    const posts: string[] = [];
    notifyInboxEntry(engine, {
      post: async (e) => void posts.push(e.payloadId),
      prefs: async () => {
        throw new Error('keystore locked');
      },
    });
    emit(entry());
    await flush();
    expect(posts).toEqual(['p1']);
  });
});

// Task 12. A send that ends in a failure posts one banner on the Mac.
describe('notifyInboxEntry failed send', () => {
  const TID = '61'.repeat(16);
  const PEER = 'aa'.repeat(16);
  function failingEngine(direction: 'in' | 'out') {
    let handler: ((event: DaakEvent) => void) | undefined;
    const at = { updatedAt: 1 };
    const engine: NotifyEngine = {
      on(cb) {
        handler = cb;
        return () => {};
      },
      listTransfers: async () => [{ transferId: TID, peerDeviceId: PEER, direction, itemCount: 1, updatedAt: at.updatedAt }],
      listThread: async () => ({
        items: [{ transferId: TID, type: 'file' as const, name: 'report.pdf', group: null, state: 'done' as const, destPath: null }],
      }),
      devices: async () => [],
    };
    return { engine, at, emit: (e: DaakEvent) => handler?.(e) };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('posts once for a failed send, also when the event repeats', async () => {
    const { engine, emit } = failingEngine('out');
    const failed: string[] = [];
    notifyInboxEntry(engine, { post: async () => {}, postFailed: async (n) => void failed.push(n.title) });
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    await flush();
    expect(failed).toEqual(["Couldn't send report.pdf"]);
  });

  // Fix round 1: Engine::retry keeps the transfer id. The same event again
  // (same updatedAt) posts nothing. A new failure (new updatedAt) posts again.
  it('posts again when a retried send fails again, and not for a repeat', async () => {
    const { engine, at, emit } = failingEngine('out');
    const failed: string[] = [];
    notifyInboxEntry(engine, { post: async () => {}, postFailed: async (n) => void failed.push(n.title) });
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    await flush();
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    await flush();
    expect(failed).toHaveLength(1);
    at.updatedAt = 2;
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    await flush();
    expect(failed).toHaveLength(2);
  });

  it('posts nothing for an inbound failure or a zero id', async () => {
    const { engine, emit } = failingEngine('in');
    const failed: string[] = [];
    notifyInboxEntry(engine, { post: async () => {}, postFailed: async (n) => void failed.push(n.title) });
    emit({ type: 'transfer.failed', transferId: TID, error: 'gone' });
    emit({ type: 'transfer.failed', transferId: '0'.repeat(32), error: 'bad frame' });
    await flush();
    expect(failed).toEqual([]);
  });

  it('survives a failed-send post that rejects', async () => {
    const { engine, emit } = failingEngine('out');
    notifyInboxEntry(engine, { post: async () => {}, postFailed: () => Promise.reject(new Error('no centre')) });
    expect(() => emit({ type: 'transfer.failed', transferId: TID, error: 'gone' })).not.toThrow();
    await flush();
  });
});

// Task 3: the macOS banner carries a thumbnail of a received photo. It is
// always on: no setting exists. `deps.thumb` gives the path.
describe('the desktop banner thumbnail', () => {
  const T = 'aa'.repeat(16);
  const P = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
  function fake(items: Array<{ type: 'text' | 'file'; name: string | null; destPath: string | null }>) {
    let handler: ((e: DaakEvent) => void) | undefined;
    const engine: NotifyEngine = {
      ...NO_ROWS,
      devices: async () => [{ deviceId: P, name: 'peer', addr: '', paired: true }],
      listThread: async () => ({
        olderCursor: null,
        items: items.map((i, n) => ({
          transferId: T, itemIndex: n, direction: 'in' as const, size: 1, text: null, state: 'done' as const,
          at: 1, transferState: 'done', error: null, group: null, ...i,
        })),
      }),
      on(cb) {
        handler = cb;
        return () => {};
      },
    };
    return { engine, emit: (e: InboxEntry) => handler?.({ type: 'inbox.received', payload: e }) };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('notifyInbox gets thumbnailPath for a received photo and none for a text', async () => {
    const make = async (p: string) => `file:///caches/thumbs/${p.length}.jpg`;
    for (const [items, want] of [
      [[{ type: 'file' as const, name: 'IMG_1.jpg', destPath: '/docs/daak/downloads/IMG_1.jpg' }], 'file:///caches/thumbs/30.jpg'],
      [[{ type: 'text' as const, name: null, destPath: null }], null],
    ] as const) {
      const { engine, emit } = fake([...items]);
      const posted: Array<string | null | undefined> = [];
      notifyInboxEntry(engine, {
        post: async (_entry, thumbnailPath) => { posted.push(thumbnailPath); },
        thumb: (e) => notificationThumb(engine, e, make, async () => {}),
      });
      emit(entry({ transferId: T, peerDeviceId: P }));
      await flush();
      expect(posted).toEqual([want]);
    }
  });

  it('a thumb reader that rejects still posts the banner with no thumbnail', async () => {
    const { engine, emit } = fake([]);
    const posted: Array<string | null | undefined> = [];
    notifyInboxEntry(engine, {
      post: async (_entry, thumbnailPath) => { posted.push(thumbnailPath); },
      thumb: () => Promise.reject(new Error('x')),
    });
    emit(entry());
    await flush();
    expect(posted).toEqual([null]);
  });

  // Final review 2: the R42p move takes a file out of daak/downloads, and a
  // path outside the makeThumbnail roots gives no thumbnail. So the move runs
  // after the thumbnail step, in the same handler.
  it('the move runs after the thumbnail, and the decode gets the path from before the move', async () => {
    const PRE = '/docs/daak/downloads/IMG_1.jpg';
    const { engine, emit } = fake([{ type: 'file', name: 'IMG_1.jpg', destPath: PRE }]);
    const order: string[] = [];
    const decoded: string[] = [];
    const posted: Array<string | null | undefined> = [];
    const make = async (p: string) => {
      decoded.push(p);
      await flush();
      order.push('thumb');
      return 'file:///caches/thumbs/x.jpg';
    };
    notifyInboxEntry(engine, {
      post: async (_entry, thumbnailPath) => { posted.push(thumbnailPath); },
      thumb: (e) => notificationThumb(engine, e, make, async () => {}),
      relocate: async () => { order.push('move'); },
    });
    emit(entry({ transferId: T, peerDeviceId: P }));
    await flush();
    await flush();
    expect(decoded).toEqual([PRE]);
    expect(order).toEqual(['thumb', 'move']);
    expect(posted).toEqual(['file:///caches/thumbs/x.jpg']);
  });

  it('the move runs when the arrival preference is off, and no decode runs', async () => {
    const { engine, emit } = fake([{ type: 'file', name: 'IMG_1.jpg', destPath: '/docs/daak/downloads/IMG_1.jpg' }]);
    const moved: string[] = [];
    let thumbs = 0;
    const posted: string[] = [];
    notifyInboxEntry(engine, {
      post: async (e) => { posted.push(e.payloadId); },
      thumb: async () => { thumbs += 1; return null; },
      relocate: async (e) => { moved.push(e.payloadId); },
      prefs: async () => ({ arrival: false }),
    });
    emit(entry());
    await flush();
    expect(moved).toEqual(['p1']);
    expect(thumbs).toBe(0);
    expect(posted).toEqual([]);
  });

  it('a move that rejects still posts the banner', async () => {
    const { engine, emit } = fake([]);
    const posted: string[] = [];
    notifyInboxEntry(engine, {
      post: async (e) => { posted.push(e.payloadId); },
      relocate: () => Promise.reject(new Error('disk')),
    });
    emit(entry());
    await flush();
    expect(posted).toEqual(['p1']);
  });

  it('index.js gives the move to onDesktopNotify and opens no second subscription for it', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const index = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');
    expect(index).toContain('onDesktopNotify((entry) => relocateInboxEntry(engine, entry));');
    expect(index).not.toContain('relocateInboxFiles');
    const relocate = readFileSync(join(__dirname, '..', 'src', 'relocate.ts'), 'utf8');
    expect(relocate).not.toContain('engine.on(');
  });

  it('the real wiring passes the thumbnail to notifyInbox', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'notify.ts'), 'utf8');
    expect(src).toContain('post: (entry, thumbnailPath) => mod.notifyInbox(entry, { thumbnailPath }),');
    expect(src).toContain('thumb: (entry) => thumbMod.notificationThumb(engine, entry),');
  });
});
