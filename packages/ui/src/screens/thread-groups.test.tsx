import React from 'react';
import { render, screen } from '@testing-library/react-native';
import type { ThreadItem } from '@daak/core';
import { threadItem } from '../testing/threadFixtures';
import { PillBubble } from '../components/FolderBubble';
import {
  folderPlaces,
  folderState,
  folderStateWord,
  folderTree,
  groupThread,
  isLibraryPath,
  pathsToThreadItems,
  rowKey,
  rowTransferId,
  savedLine,
  type FolderRow,
  type TreeNode,
  type PillRow,
  type Row,
} from './thread-groups';

const T1 = 'aa'.repeat(16);
const T2 = 'cc'.repeat(16);

/** One file of a folder. `rel` is the path below the folder. */
function child(rel: string, p: Partial<ThreadItem> = {}, name = 'album', files = 3, bytes = 3000): ThreadItem {
  return threadItem({
    transferId: T1,
    type: 'file',
    text: null,
    name: rel.split('/').pop() ?? rel,
    size: 1000,
    destPath: `/d/${name}/${rel}`,
    group: { name, rel, files, bytes },
    ...p,
  });
}

const folderOf = (rows: ReturnType<typeof groupThread>, i: number): FolderRow => {
  const r = rows[i];
  if (r.kind !== 'folder') throw new Error(`row ${i} is not a folder`);
  return r;
};

describe('groupThread', () => {
  it('groups_children_of_one_folder_into_one_row', () => {
    const rows = groupThread([child('a.txt', { itemIndex: 0 }), child('b.txt', { itemIndex: 1 }), child('c.txt', { itemIndex: 2 })]);
    expect(rows).toHaveLength(1);
    const f = folderOf(rows, 0);
    expect(f.name).toBe('album');
    expect(f.children.map((c) => c.itemIndex)).toEqual([0, 1, 2]);
    expect(f.transferId).toBe(T1);
    expect(f.direction).toBe('in');
  });

  it('keeps_a_loose_item_as_an_item_row', () => {
    const loose = threadItem({ transferId: T2, text: 'note' });
    const rows = groupThread([loose]);
    expect(rows).toEqual([{ kind: 'item', item: loose }]);
  });

  it('folder_takes_the_place_of_its_first_child', () => {
    const before = threadItem({ transferId: T2, itemIndex: 0, text: 'before' });
    const between = threadItem({ transferId: T2, itemIndex: 1, text: 'between' });
    const rows = groupThread([before, child('a.txt', { itemIndex: 0 }), between, child('b.txt', { itemIndex: 1 })]);
    expect(rows.map((r) => r.kind)).toEqual(['item', 'folder', 'item']);
    expect(folderOf(rows, 1).children).toHaveLength(2);
  });

  it('two_folders_in_one_transfer_stay_two_rows', () => {
    const rows = groupThread([
      child('a.txt', { itemIndex: 0 }, 'album'),
      child('b.txt', { itemIndex: 1 }, 'docs'),
      child('c.txt', { itemIndex: 2 }, 'album'),
    ]);
    expect(rows).toHaveLength(2);
    expect(folderOf(rows, 0).name).toBe('album');
    expect(folderOf(rows, 0).children).toHaveLength(2);
    expect(folderOf(rows, 1).name).toBe('docs');
    expect(folderOf(rows, 0).key).not.toBe(folderOf(rows, 1).key);
  });

  // Review Focus 2: the page budget can cut the children. The totals come from
  // the group, so the row does not shrink with the page.
  it('uses_group_totals_not_the_loaded_count', () => {
    const rows = groupThread([child('a.txt', {}, 'album', 12, 34_000_000)]);
    const f = folderOf(rows, 0);
    expect(f.files).toBe(12);
    expect(f.bytes).toBe(34_000_000);
    expect(f.cut).toBe(true);
    const whole = folderOf(groupThread([child('a.txt', {}, 'album', 1, 10)]), 0);
    expect(whole.cut).toBe(false);
  });
});

describe('folderState', () => {
  it('one_failed_child_makes_the_folder_failed', () => {
    const out = { direction: 'out' as const, transferState: 'done' };
    expect(folderState([child('a', out), child('b', { ...out, state: 'failed' })])).toBe('failed');
    expect(folderState([child('a'), child('b')])).toBe('done');
  });

  it('receiving_beats_failed', () => {
    expect(folderState([child('a', { state: 'failed' }), child('b', { state: 'receiving' })])).toBe('receiving');
    expect(folderState([child('a', { state: 'failed' }), child('b', { state: 'verifying' })])).toBe('receiving');
    const out = { direction: 'out' as const, transferState: 'active' };
    expect(folderState([child('a', { ...out, state: 'failed' }), child('b', { ...out, state: 'receiving' })])).toBe('sending');
  });

  it('names the held, waiting, trying, and stopped states', () => {
    expect(folderState([child('a'), child('b', { state: 'quarantined' })])).toBe('held');
    const out = (transferState: string) => ({ direction: 'out' as const, transferState, state: 'pending' as const });
    expect(folderState([child('a', out('queued'))])).toBe('waiting');
    expect(folderState([child('a', out('paused'))])).toBe('trying');
    expect(folderState([child('a', out('active'))])).toBe('sending');
    expect(folderState([child('a', { ...out('canceled'), state: 'failed' })])).toBe('stopped');
  });

  // Task 3: the engine writes `active` on the sender row. An outgoing child has
  // no item row, so it reads `pending`, and the transfer state decides.
  it('an outgoing group with an active transfer shows sending', () => {
    const out = { direction: 'out' as const, transferState: 'active', state: 'pending' as const };
    expect(folderState([child('a', out), child('b', out)])).toBe('sending');
  });

  it('with queued it shows waiting', () => {
    const out = { direction: 'out' as const, transferState: 'queued', state: 'pending' as const };
    expect(folderState([child('a', out), child('b', out)])).toBe('waiting');
  });

  // The engine derives `receiving` for an inbound row with no item row, but a
  // `pending` inbound row is not "waiting to send".
  it('calls an inbound pending child receiving', () => {
    expect(folderState([child('a', { state: 'pending', transferState: 'active' })])).toBe('receiving');
  });
});

describe('folderTree', () => {
  it('tree_nests_subfolders_from_group_rel', () => {
    const top = child('top.txt');
    const mid = child('sub/mid.png');
    const deep = child('sub/deeper/deep.mov');
    const tree = folderTree([deep, top, mid]);
    expect(tree.map((n) => (n.kind === 'dir' ? `${n.name}/` : n.item.group?.rel))).toEqual(['sub/', 'top.txt']);
    const sub = tree[0];
    if (sub.kind !== 'dir') throw new Error('sub is not a dir');
    expect(sub.children.map((n) => (n.kind === 'dir' ? `${n.name}/` : n.item.group?.rel))).toEqual(['deeper/', 'sub/mid.png']);
    const deeper = sub.children[0];
    if (deeper.kind !== 'dir') throw new Error('deeper is not a dir');
    expect(deeper.children).toEqual([{ kind: 'file', item: deep }]);
  });
});

/** The names, rels, and sizes of a tree, without the item fields that the adapter cannot know. */
const shape = (nodes: TreeNode[]): unknown[] =>
  nodes.map((n) => (n.kind === 'dir' ? { dir: n.name, children: shape(n.children) } : { rel: n.item.group?.rel, name: n.item.name, size: n.item.size }));

describe('pathsToThreadItems', () => {
  it('the adapter and folderTree give the same tree', () => {
    const rels = ['b/two.png', 'top.txt', 'a/x/one.mov', 'a/three.pdf'];
    const items = rels.map((rel, i) => child(rel, { itemIndex: i }));
    const paths = rels.map((rel) => ({ path: rel, size: 1000 }));
    const fromItems = folderTree(items);
    const fromPaths = folderTree(pathsToThreadItems(paths));
    expect(shape(fromPaths)).toEqual(shape(fromItems));
    expect(shape(fromPaths)).toEqual([
      { dir: 'a', children: [{ rel: 'a/three.pdf', name: 'three.pdf', size: 1000 }, { dir: 'x', children: [{ rel: 'a/x/one.mov', name: 'one.mov', size: 1000 }] }] },
      { dir: 'b', children: [{ rel: 'b/two.png', name: 'two.png', size: 1000 }] },
      { rel: 'top.txt', name: 'top.txt', size: 1000 },
    ]);
  });

  it('deep nesting', () => {
    const rel = `${Array.from({ length: 10 }, (_, i) => `d${i}`).join('/')}/leaf.txt`;
    let level = folderTree(pathsToThreadItems([{ path: rel, size: 5 }]));
    for (let i = 0; i < 10; i += 1) {
      const n = level[0];
      if (n.kind !== 'dir') throw new Error(`level ${i} is not a dir`);
      expect(n.name).toBe(`d${i}`);
      level = n.children;
    }
    expect(level).toHaveLength(1);
    expect(level[0].kind === 'file' && level[0].item.name).toBe('leaf.txt');
  });

  it('a Unicode path', () => {
    const rels = ['фото/日本語 ✓.jpg', 'фото/émoji 😀.png'];
    const tree = folderTree(pathsToThreadItems(rels.map((path) => ({ path, size: 1 }))));
    expect(shape(tree)).toEqual(shape(folderTree(rels.map((rel, i) => child(rel, { itemIndex: i, size: 1 })))));
    const dir = tree[0];
    if (dir.kind !== 'dir') throw new Error('not a dir');
    expect(dir.name).toBe('фото');
    expect(dir.children.map((n) => n.kind === 'file' && n.item.name)).toEqual(['émoji 😀.png', '日本語 ✓.jpg']);
  });

  it('a folder root gives each item its full path', () => {
    const [item] = pathsToThreadItems([{ path: 'sub/a.jpg', size: 7 }], '/copies/album');
    expect(item.destPath).toBe('/copies/album/sub/a.jpg');
    expect(item.group?.rel).toBe('sub/a.jpg');
    expect(item.direction).toBe('out');
  });
});

describe('folderPlaces', () => {
  it('reads both library path formats', () => {
    expect(isLibraryPath('photos:ABC/L0/001')).toBe(true);
    expect(isLibraryPath('content://media/external/images/media/12')).toBe(true);
    expect(isLibraryPath('/d/album/a.jpg')).toBe(false);
    expect(isLibraryPath(null)).toBe(false);
  });

  // Task 11: the strings that each native saveToLibrary returns. iOS returns
  // `"photos:" + localIdentifier`. Android returns the MediaStore insert URI.
  // These samples come from the native source. A device run must confirm them
  // (task 11 report, human checklist).
  it('native_library_paths_are_recognised_by_isLibraryPath', () => {
    expect(isLibraryPath('photos:6F1A2B3C-4D5E-4F70-8192-A3B4C5D6E7F8/L0/001')).toBe(true);
    expect(isLibraryPath('content://media/external/images/media/1000000034')).toBe(true);
    expect(isLibraryPath('content://media/external/video/media/1000000035')).toBe(true);
    // A file that moveReceivedFiles put in a SAF folder is not in the library.
    expect(
      isLibraryPath(
        'content://com.android.externalstorage.documents/tree/primary%3ADaak/document/primary%3ADaak%2Falbum%2Fa.pdf',
      ),
    ).toBe(false);
    // A file that moveReceivedFiles put in the iOS or macOS save folder.
    expect(isLibraryPath('/Users/me/Downloads/album/sub/a.pdf')).toBe(false);
  });

  it('places_is_mixed_when_some_children_are_library_paths', () => {
    const kids = [child('a.jpg', { destPath: 'photos:1' }), child('b.pdf')];
    expect(folderPlaces(kids, 1)).toBe('mixed');
    expect(folderPlaces([child('a.jpg', { destPath: 'content://media/x/1' })], 1)).toBe('library');
    expect(folderPlaces([child('b.pdf')], 0)).toBe('folder');
  });

  it('places_is_library_failed_when_media_stayed_in_the_save_folder', () => {
    expect(folderPlaces([child('a.jpg'), child('b.pdf')], 1)).toBe('library-failed');
  });

  it('places_is_null_for_a_sent_folder', () => {
    expect(folderPlaces([child('a.jpg', { direction: 'out', destPath: 'photos:1' })], 1)).toBeNull();
    // An unfinished folder has no place yet.
    expect(folderPlaces([child('a.jpg', { state: 'receiving' })], 1)).toBeNull();
  });
});

describe('savedLine', () => {
  it('saved_line_names_both_places_for_a_mixed_folder', () => {
    expect(savedLine('mixed', 'Photos', 'Daak')).toBe('Saved to Photos and Daak');
    expect(savedLine('library', 'Gallery', 'Downloads')).toBe('Saved to Gallery');
    expect(savedLine('folder', undefined, 'Downloads / Daak')).toBe('Saved to Downloads / Daak');
    expect(savedLine('library-failed', 'Photos', 'Daak')).toBe('Saved to Daak');
    expect(savedLine(null, 'Photos', 'Daak')).toBeNull();
    // A name that the host did not give makes no line.
    expect(savedLine('folder')).toBeNull();
  });
});

describe('folderStateWord', () => {
  it('says_how_many_files_of_a_received_folder_did_not_arrive', () => {
    const kids = [child('a', { state: 'failed' }), child('b', { state: 'failed' }), child('c', { state: 'done' })];
    const f = folderOf(groupThread(kids), 0);
    expect(f.state).toBe('failed');
    expect(folderStateWord(f)).toBe('2 of 3 did not arrive');
  });

  it('folderStateWord uses doneCount when given', () => {
    const kids = [child('a', { state: 'receiving' }), child('b', { state: 'receiving' }), child('c', { state: 'receiving' })];
    const f = folderOf(groupThread(kids), 0);
    expect(f.state).toBe('receiving');
    expect(folderStateWord(f)).toBe('Receiving 0 of 3');
    expect(folderStateWord(f, 2)).toBe('Receiving 2 of 3');
    expect(folderStateWord(f, 0)).toBe('Receiving 0 of 3');
  });
});

// Task 8: one send of more than 3 loose files is one selection. It shows one pill.
describe('groupThread pill', () => {
  const T3 = 'dd'.repeat(16);
  const file = (i: number, p: Partial<ThreadItem> = {}): ThreadItem =>
    threadItem({ transferId: T2, itemIndex: i, type: 'file', text: null, name: `f${i}.jpg`, size: 1024, destPath: `/d/f${i}.jpg`, ...p });
  const pillOf = (rows: Row[], i: number): PillRow => {
    const r = rows[i];
    if (r.kind !== 'pill') throw new Error(`row ${i} is not a pill`);
    return r;
  };
  const mountPill = (row: PillRow) => render(<PillBubble row={row} open={false} onToggle={() => {}} />);

  it('3 loose items give plain rows', () => {
    const rows = groupThread([file(0), file(1), file(2)]);
    expect(rows.map((r) => r.kind)).toEqual(['item', 'item', 'item']);
  });

  it('4 loose items give one pill', () => {
    const rows = groupThread([file(0), file(1), file(2), file(3)]);
    expect(rows).toHaveLength(1);
    const p = pillOf(rows, 0);
    expect(p.transferId).toBe(T2);
    expect(p.items.map((i) => i.itemIndex)).toEqual([0, 1, 2, 3]);
    expect(p.bytes).toBe(4096);
    expect(p.failed).toBe(0);
    expect(p.direction).toBe('in');
  });

  it('two transfers do not merge', () => {
    // 2 files of each of 2 sends: 4 files, but no send has more than 3.
    const split = groupThread([file(0), file(1), file(2, { transferId: T3 }), file(3, { transferId: T3 })]);
    expect(split.map((r) => r.kind)).toEqual(['item', 'item', 'item', 'item']);
    const two = groupThread([0, 1, 2, 3].map((i) => file(i)).concat([0, 1, 2, 3].map((i) => file(i, { transferId: T3 }))));
    expect(two).toHaveLength(2);
    expect(pillOf(two, 0).transferId).toBe(T2);
    expect(pillOf(two, 1).transferId).toBe(T3);
    expect(rowKey(two[0])).not.toBe(rowKey(two[1]));
  });

  it('a batch and a folder keep their rows', () => {
    // A folder of 5 files stays one folder row. It does not become a pill.
    const kids = ['a', 'b', 'c', 'd', 'e'].map((n, i) => child(n, { itemIndex: i }, 'album', 5, 5000));
    const rows = groupThread(kids);
    expect(rows.map((r) => r.kind)).toEqual(['folder']);
    expect(folderOf(rows, 0).children).toHaveLength(5);
  });

  it('a failed item raises the failed count', () => {
    const rows = groupThread([file(0), file(1, { state: 'failed' }), file(2), file(3)]);
    const p = pillOf(rows, 0);
    expect(p.failed).toBe(1);
    expect(p.state).toBe('failed');
    mountPill(p);
    expect(screen.getByText('1 of 4 did not arrive')).toBeTruthy();
    const out = { direction: 'out' as const, transferState: 'failed' };
    const sent = pillOf(groupThread([0, 1, 2, 3].map((i) => file(i, { ...out, state: i < 2 ? 'failed' : 'done' }))), 0);
    // An outbound transfer that failed makes each item read as failed.
    expect(sent.failed).toBe(4);
  });

  it('a transfer with a cut item list (truncated) still makes a pill and shows the loaded count', () => {
    const rows = groupThread([0, 1, 2, 3, 4].map((i) => file(i, { truncated: true })));
    const p = pillOf(rows, 0);
    expect(p.items).toHaveLength(5);
    mountPill(p);
    expect(screen.getByText('5 files · 5.0 KB')).toBeTruthy();
    expect(screen.getByLabelText(/^5 files, 5\.0 KB/)).toBeTruthy();
  });

  it('the pill label uses the plural rule: "1 file" and "N files"', () => {
    const p = pillOf(groupThread([0, 1, 2, 3].map((i) => file(i))), 0);
    mountPill({ ...p, items: p.items.slice(0, 1), bytes: 1024 });
    expect(screen.getByText('1 file · 1.0 KB')).toBeTruthy();
    expect(screen.getByLabelText(/^1 file, 1\.0 KB/)).toBeTruthy();
  });

  it('a pill with no known size has no trailing dot in its title', () => {
    const p = pillOf(groupThread([0, 1, 2, 3].map((i) => file(i, { size: 0 }))), 0);
    mountPill({ ...p, bytes: 0 });
    expect(screen.getByText('4 files')).toBeTruthy();
    expect(screen.queryByText(/·/)).toBeNull();
  });

  it('a mixed transfer of loose files and a folder counts only the loose files', () => {
    const kids = ['a', 'b', 'c'].map((n, i) => child(n, { transferId: T2, itemIndex: 10 + i }, 'album', 3, 3000));
    const note = threadItem({ transferId: T2, itemIndex: 20, text: 'note' });
    const rows = groupThread([file(0), kids[0], file(1), kids[1], file(2), kids[2], file(3), note]);
    expect(rows.map((r) => r.kind)).toEqual(['pill', 'folder', 'item']);
    expect(pillOf(rows, 0).items.map((i) => i.itemIndex)).toEqual([0, 1, 2, 3]);
    expect(pillOf(rows, 0).bytes).toBe(4096);
    expect(folderOf(rows, 1).children).toHaveLength(3);
    // 3 loose files and a folder of 3: no pill.
    const few = groupThread([file(0), kids[0], file(1), kids[1], file(2), kids[2]]);
    expect(few.map((r) => r.kind)).toEqual(['item', 'folder', 'item', 'item']);
  });

  it('rowKey is exhaustive', () => {
    // A Row kind that has no entry here is a type error: the record needs every kind.
    const one: Record<Row['kind'], Row> = {
      item: { kind: 'item', item: file(0) },
      folder: folderOf(groupThread([child('a')]), 0),
      pill: pillOf(groupThread([0, 1, 2, 3].map((i) => file(i))), 0),
    };
    expect(rowKey(one.item)).toBe(`${T2}:0`);
    expect(rowKey(one.folder)).toBe(`folder:${T1}:album`);
    expect(rowKey(one.pill)).toBe(`pill:${T2}`);
    expect(Object.values(one).map(rowTransferId)).toEqual([T2, T1, T2]);
    // A kind that Row does not have fails the type check and throws at run time.
    // @ts-expect-error 'other' is not a Row kind
    const bad: Row = { kind: 'other' };
    expect(() => rowKey(bad)).toThrow();
    expect(() => rowTransferId(bad)).toThrow();
  });
});
