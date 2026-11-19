import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildFailedNotification,
  buildNotification,
  failedSendNotice,
  inboxActions,
  receivedText,
  safeName,
} from '../js/actions';
import type { FailedSendEngine, InboxNotificationEntry, NotifyAction } from '../js/actions';

// No `as any`. The engine's real InboxEntry has EIGHT required fields
// (payloadId, transferId, peerDeviceId, kind, itemCount, summary, receivedAt,
// savedPaths -- packages/core/src/engine/types.ts:11-26), so the plan's
// `{payloadId, summary, kind, itemCount} as any` fixture worked only by
// disabling the type check. buildNotification takes the three-field structural
// subset instead (read js/actions.ts for why there is no @daak/core dependency),
// so a real InboxEntry is assignable to it and the fixture is fully typed.
const entry = (fields: Partial<InboxNotificationEntry> = {}): InboxNotificationEntry => ({
  payloadId: 'p1',
  itemCount: 1,
  summary: 'IMG_1234.jpg',
  ...fields,
});

describe('inboxActions', () => {
  // R37, applied to desktop exactly as packages/platform/src/notify.ts:10-18
  // applies it to mobile: a button that does nothing is worse than no button.
  // Only 'open' is installed. See the withhold comments in js/actions.ts for
  // what to add back and when.
  it('installs only Open', () => {
    expect(inboxActions().map((action) => action.id)).toEqual(['open']);
    expect(inboxActions().map((action) => action.label)).toEqual(['Open']);
  });

  // The WITHHELD ids, pinned so a re-add is a deliberate edit to this test
  // rather than a silent consequence of someone tidying the array. These are
  // the two that used to be installed and now have no implementation behind
  // them: 'share' (no desktop re-share surface) and 'show' (reveal has no
  // implementation, and its label promised Finder).
  it('withholds share and show, which have no implementation', () => {
    const ids = inboxActions().map((action) => action.id);
    expect(ids).not.toContain('share');
    expect(ids).not.toContain('show');
  });

  // The TYPE still carries all three ids, because the vocabulary is frozen and
  // the withheld ids stay nameable. A withheld id is absent from the LIST, not
  // from the type -- the same split as DAK_RECEIVED_ACTIONS vs
  // DAK_REGISTERED_ACTIONS in packages/platform/src/notify.ts.
  //
  // A COMPILE-TIME pin, not a runtime one. The earlier version of this test
  // built a three-element array and asserted its length, which is tautological:
  // it passed for any type, and would have passed unchanged if the union had
  // been widened to include 'folder'. @ts-expect-error inverts the check -- it
  // FAILS typecheck if the assignment below ever becomes legal, so the union
  // can neither lose an id nor gain one without tsc objecting. Vitest does not
  // typecheck, so this assertion does nothing at RUN time; `tsc --noEmit` in the
  // typecheck script is what enforces it. That is why the two lines below are
  // deliberately never evaluated as a claim about the type.
  it('keeps the vocabulary type frozen at three ids', () => {
    // @ts-expect-error 'folder' is not in the frozen vocabulary and must never be.
    const notAnActionId: NotifyAction['id'] = 'folder';
    expect(notAnActionId).toBe('folder');
  });
});

// THE PARITY INVARIANT. js/actions.ts's inboxActions() is the source of truth
// for which buttons exist, and macos/RNNotify.mm mirrors it in a category table
// that no compiler, type or test connects to the other. Round 2 changed the TS
// list and the .mm in the same commit and nothing would have caught it if only
// one had moved -- an id in the table with nothing in the list is a button that
// lies, which is exactly what R37 exists to prevent, and an id in the list with
// nothing in the table is a notification with a missing button.
//
// Read the .mm as TEXT, not by compiling or linking it. Compiling would need a
// pod install, and linking would need a running app; a regex over the source is
// the one check that runs in CI, on Linux, with no toolchain.
describe('macOS category parity', () => {
  const source = readFileSync(join(__dirname, '..', 'macos', 'RNNotify.mm'), 'utf8');

  // Deliberately `actionWithIdentifier:`, not the more general Notification
  // Action/Category identifier spelling. A category has an identifier too, and
  // matching that as well would make this test compare the category name
  // ('daak.inbox') against an action id and fail for the right reason at the
  // wrong time.
  const registered = [...source.matchAll(/actionWithIdentifier:@"([^"]+)"/g)].map((m) => m[1]);

  it('installs exactly the actions inboxActions returns, in the same order', () => {
    expect(registered).toEqual(inboxActions().map((action) => action.id));
  });

  // The table is built as a literal @[ ... ] array in +load, so a count of
  // matchAll hits IS a count of installed actions. Asserting it is non-empty
  // means the parity test above cannot pass VACUOUSLY, which is the one failure
  // mode a file-reading invariant has: a typo in the regex returns [], []
  // equals [], green, and the invariant guards nothing.
  it('found the action table at all', () => {
    expect(registered.length).toBeGreaterThan(0);
  });
});

describe('buildNotification', () => {
  it('builds a daak.inbox notification carrying the payload id and actions', () => {
    const notification = buildNotification(entry());
    expect(notification.category).toBe('daak.inbox');
    expect(notification.payloadId).toBe('p1');
    expect(notification.body).toContain('IMG_1234.jpg');
    expect(notification.actions).toHaveLength(1);
  });

  it('pluralises multi-item batches', () => {
    expect(buildNotification(entry({ payloadId: 'p2', itemCount: 3 })).title).toContain('3 items');
  });

  // The singular arm is what the plan's title pluraliser gets wrong when it is
  // only ever tested on a batch, and it is the arm almost every real text share
  // lands on.
  it('uses the singular for a single item', () => {
    expect(buildNotification(entry()).title).toBe('Received 1 item');
  });

  // Wave 4 fix round 1: the words follow notifications.html ("Received 240 files
  // from Pixel 8"). A saved path for every item proves that every item is a
  // file. Without that proof a count can hold a text, so it stays "items".
  it('says files when every item is a saved file', () => {
    expect(buildNotification(entry({ itemCount: 3, savedPaths: ['/d/a', '/d/b', '/d/c'] })).title).toBe('Received 3 files');
    expect(buildNotification(entry({ savedPaths: ['/d/IMG_1234.jpg'] })).title).toBe('Received 1 file');
    expect(buildNotification(entry({ itemCount: 3, savedPaths: ['/d/a'] })).title).toBe('Received 3 items');
    expect(buildNotification(entry({ itemCount: 3, savedPaths: null })).title).toBe('Received 3 items');
  });

  // NOT desktop's `daak.received`: that is packages/platform's MOBILE category,
  // frozen in DAK_RECEIVED_CATEGORY with `daak.open`/`daak.share`/`daak.folder`
  // ids. This task's ids are the plain `open`/`share`/`show` the plan pins, and
  // they reach desktop as a native event -- RNNotify.mm emits
  // DaakSystemNotifyAction {actionId, payloadId} to apps/desktop/src/notify.ts's
  // planNotifyAction, which is their only consumer. (An earlier version of this
  // comment claimed apps/desktop/src/routes.ts parsed them, and named a
  // parseNotificationRoute there. That parser was a Windows toast-argument
  // format, Windows is out of scope for this phase, and both the function and
  // the claim are gone: routes.ts exports parseDirectShareRoute only.) Pinning
  // the category here so a future edit cannot quietly collapse the two
  // vocabularies into one.
  it('keeps the desktop category and ids separate from mobile daak.received', () => {
    const notification = buildNotification(entry());
    expect(notification.category).toBe('daak.inbox');
    expect(notification.category).not.toBe('daak.received');
    expect(inboxActions().map((action) => action.id)).not.toContain('daak.open' as never);
  });

  // A fresh array every call, so a caller that mutates the returned list cannot
  // change what the next notification shows.
  it('returns independent action lists', () => {
    const first = buildNotification(entry());
    first.actions.pop();
    expect(buildNotification(entry()).actions).toHaveLength(1);
  });
});

// Task 12. The text of a received folder. The name and the count come from the
// entry of the inbox.received event, from before the move.
describe('receivedText', () => {
  const folderEntry = (fields: Partial<InboxNotificationEntry> = {}): InboxNotificationEntry =>
    entry({
      itemCount: 12,
      summary: '12 files',
      groupRoots: ['/data/downloads/album'],
      savedPaths: Array.from({ length: 12 }, (_, i) => `/data/downloads/album/sub/f${i}.jpg`),
      ...fields,
    });
  const inLibrary = (p: string) => p.startsWith('photos:') || p.startsWith('content://media/');

  it('names a received folder and counts its files', () => {
    expect(receivedText(folderEntry())).toEqual({ title: 'Received a folder', body: 'album · 12 files' });
  });

  it('gives null for loose files, so the old text stays', () => {
    expect(receivedText(entry({ savedPaths: ['/data/downloads/a.txt'] }))).toBeNull();
    expect(receivedText(entry({ groupRoots: [], savedPaths: ['/data/downloads/a.txt'] }))).toBeNull();
  });

  it('gives one line for each folder of an entry with two groups', () => {
    const two = folderEntry({
      groupRoots: ['/data/downloads/album', '/data/downloads/photos-1'],
      savedPaths: [
        '/data/downloads/album/a.jpg',
        '/data/downloads/album/b.pdf',
        '/data/downloads/photos-1/c.jpg',
      ],
    });
    expect(receivedText(two)).toEqual({ title: 'Received 2 folders', body: 'album · 2 files\nphotos-1 · 1 file' });
  });

  it('counts a root only on a whole path component', () => {
    const near = folderEntry({
      groupRoots: ['/data/downloads/photos'],
      savedPaths: ['/data/downloads/photos/a.jpg', '/data/downloads/photos-1/b.jpg'],
    });
    expect(receivedText(near)).toEqual({ title: 'Received a folder', body: 'photos · 1 file\nand 1 other file' });
  });

  it('adds the places line for a mixed folder, from the paths after the move', () => {
    const e = folderEntry({
      itemCount: 3,
      savedPaths: ['/data/downloads/album/a.jpg', '/data/downloads/album/b.pdf', '/data/downloads/album/c.mov'],
    });
    const moved = ['photos:ID1', '/Daak/album/b.pdf', 'photos:ID2'];
    expect(receivedText(e, moved, { library: 'Photos', saveFolder: 'Daak', inLibrary })).toEqual({
      title: 'Received a folder',
      body: 'album · 3 files\nPhotos and videos: Photos. Other files: Daak.',
    });
  });

  it('adds no places line when the whole folder went to one place', () => {
    const e = folderEntry({ itemCount: 2, savedPaths: ['/data/downloads/album/a.jpg', '/data/downloads/album/b.jpg'] });
    const moved = ['content://media/external/images/media/1', 'content://media/external/images/media/2'];
    expect(receivedText(e, moved, { library: 'Gallery', saveFolder: 'Downloads', inLibrary })?.body).toBe('album · 2 files');
  });
});

describe('buildNotification of a folder', () => {
  it('uses the folder text on the Mac', () => {
    const n = buildNotification(
      entry({ itemCount: 2, groupRoots: ['/out/album'], savedPaths: ['/out/album/a.txt', '/out/album/b/c.txt'] }),
    );
    expect(n.title).toBe('Received a folder');
    expect(n.body).toBe('album · 2 files');
  });
});

// Task 12. The failed-send notification. The engine fires transfer.failed once
// on a terminal failure. The names come from the items of that transfer.
describe('failedSendNotice', () => {
  const TID = '11'.repeat(16);
  const PEER = 'aa'.repeat(16);
  type Item = { transferId: string; type: 'text' | 'file'; name: string | null; group: { name: string } | null };
  const fake = (direction: 'in' | 'out', itemCount: number, items: Item[]) => {
    const calls = { transfers: 0, thread: [] as string[] };
    const engine: FailedSendEngine = {
      listTransfers: async () => {
        calls.transfers += 1;
        return [
          { transferId: '22'.repeat(16), peerDeviceId: 'bb'.repeat(16), direction: 'out' as const, itemCount: 1, updatedAt: 5 },
          { transferId: TID, peerDeviceId: PEER, direction, itemCount, updatedAt: 7 },
        ];
      },
      listThread: async (peer: string) => {
        calls.thread.push(peer);
        return {
          items: [{ transferId: '33'.repeat(16), type: 'file' as const, name: 'other.txt', group: null }, ...items],
        };
      },
    };
    return { engine, calls };
  };
  const file = (name: string, group: string | null = null): Item => ({
    transferId: TID,
    type: 'file',
    name,
    group: group === null ? null : { name: group },
  });

  it('failed_send_of_a_folder_says_couldnt_send_album', async () => {
    const { engine, calls } = fake('out', 3, [file('a.jpg', 'album'), file('b.jpg', 'album'), file('c.pdf', 'album')]);
    expect(await failedSendNotice(engine, TID)).toEqual({
      transferId: TID,
      peerDeviceId: PEER,
      updatedAt: 7,
      title: "Couldn't send album",
      body: 'Open Daak to try again.',
    });
    expect(calls.thread).toEqual([PEER]);
  });

  it('failed_send_of_one_file_uses_the_file_name', async () => {
    const { engine } = fake('out', 1, [file('report.pdf')]);
    expect((await failedSendNotice(engine, TID))?.title).toBe("Couldn't send report.pdf");
  });

  it('failed_send_of_three_loose_files_says_3_files', async () => {
    const { engine } = fake('out', 3, [file('a.txt'), file('b.txt'), file('c.txt')]);
    expect((await failedSendNotice(engine, TID))?.title).toBe("Couldn't send 3 files");
  });

  it('a failed note says a note', async () => {
    const { engine } = fake('out', 1, [{ transferId: TID, type: 'text', name: null, group: null }]);
    expect((await failedSendNotice(engine, TID))?.title).toBe("Couldn't send a note");
  });

  it('gives null when the row has 0 items and the page holds none', async () => {
    const { engine } = fake('out', 0, []);
    expect(await failedSendNotice(engine, TID)).toBeNull();
  });

  it('uses the transfer item count when the page holds none of its items', async () => {
    const { engine } = fake('out', 4, []);
    expect((await failedSendNotice(engine, TID))?.title).toBe("Couldn't send 4 files");
  });

  it('an_inbound_failure_posts_no_failed_send_notification', async () => {
    const { engine, calls } = fake('in', 1, [file('report.pdf')]);
    expect(await failedSendNotice(engine, TID)).toBeNull();
    expect(calls.thread).toEqual([]);
  });

  it('a_zero_transfer_id_posts_nothing', async () => {
    const { engine, calls } = fake('out', 1, [file('report.pdf')]);
    expect(await failedSendNotice(engine, '0'.repeat(32))).toBeNull();
    expect(calls.transfers).toBe(0);
  });

  it('gives null for a transfer that the engine does not list', async () => {
    const { engine } = fake('out', 1, [file('report.pdf')]);
    expect(await failedSendNotice(engine, '44'.repeat(16))).toBeNull();
  });
});

describe('buildFailedNotification', () => {
  it('builds a Mac notification with its own id and the Open action', () => {
    const n = buildFailedNotification({
      transferId: '11'.repeat(16),
      peerDeviceId: 'aa'.repeat(16),
      updatedAt: 1,
      title: "Couldn't send album",
      body: 'Open Daak to try again.',
    });
    expect(n).toEqual({
      payloadId: `failed:${'11'.repeat(16)}`,
      category: 'daak.inbox',
      title: "Couldn't send album",
      body: 'Open Daak to try again.',
      actions: [{ id: 'open', label: 'Open' }],
    });
  });
});

describe('safeName', () => {
  it('safeName_gives_one_clean_line_for_newline_bidi_zero_width_and_line_separator', () => {
    const out = safeName('al\nbum\u202E\u200B\u2028x\u2029y\r\u061Cz');
    expect(out).toBe('al bum x y z');
    expect(out).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it('safeName_keeps_the_words_of_a_note_apart', () => {
    expect(safeName('a\nb')).toBe('a b');
    expect(safeName('a\r\n\r\n\tb')).toBe('a b');
    expect(safeName('\n a\u0085b \n')).toBe('a b');
  });

  it('safeName_cuts_200_characters_to_60_code_points', () => {
    const out = safeName('a'.repeat(200));
    expect(out).toBe('a'.repeat(60) + '\u2026');
    expect([...out].length).toBe(61);
  });

  it('safeName_does_not_split_a_surrogate_pair', () => {
    const out = safeName('a'.repeat(59) + '\u{1F600}' + 'b'.repeat(20));
    expect(out).toBe('a'.repeat(59) + '\u{1F600}\u2026');
    expect(out.charCodeAt(out.length - 3)).toBe(0xd83d);
    expect(out.charCodeAt(out.length - 2)).toBe(0xde00);
  });

  it('Pin: normal names come out unchanged', () => {
    for (const name of ['album', 'photo 1.jpg', '\u00DCn\u00EFcode', 'a'.repeat(60), '\u{1F600}'.repeat(60)]) {
      expect(safeName(name)).toBe(name);
    }
  });

  it('gives an empty string when nothing is left after cleaning', () => {
    expect(safeName('\n\u200B\u202E')).toBe('');
  });
});

describe('notification text uses safeName', () => {
  const evil = 'x\nFAKE\u202E\u200B';
  it('a_received_folder_notification_uses_safeName_for_the_folder_name_the_file_name_the_device_name_and_the_summary', () => {
    const folder = buildNotification({
      payloadId: 'p1',
      itemCount: 1,
      summary: evil,
      groupRoots: ['/data/' + evil],
      savedPaths: ['/data/' + evil + '/a.jpg'],
    });
    expect(folder.body).toBe('x FAKE \u00B7 1 file');
    const loose = buildNotification({ payloadId: 'p2', itemCount: 1, summary: evil });
    expect(loose.body).toBe('x FAKE');
    // A name that is long is cut in the body too.
    const long = buildNotification({ payloadId: 'p3', itemCount: 1, summary: 'n'.repeat(200) });
    expect(long.body).toBe('n'.repeat(60) + '\u2026');
  });

  it('failedSendNotice_uses_safeName_for_name_and_group_name', async () => {
    const TID = '11'.repeat(16);
    const mk = (items: { name: string | null; group: { name: string } | null }[], count: number): FailedSendEngine => ({
      listTransfers: async () => [{ transferId: TID, peerDeviceId: 'aa'.repeat(16), direction: 'out', itemCount: count, updatedAt: 1 }],
      listThread: async () => ({ items: items.map((i) => ({ transferId: TID, type: 'file' as const, ...i })) }),
    });
    const one = await failedSendNotice(mk([{ name: evil, group: null }], 1), TID);
    expect(one?.title).toBe("Couldn't send x FAKE");
    const grp = await failedSendNotice(mk([{ name: 'a', group: { name: evil } }], 1), TID);
    expect(grp?.title).toBe("Couldn't send x FAKE");
  });
});
