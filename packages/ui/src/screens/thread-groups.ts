import type { ThreadItem } from '@daak/core';
import { bubbleKind } from '../components/Bubble';
import { itemKey } from './thread-merge';

/** The state of a whole folder. The bubble shows one word for it. */
export type FolderState = 'receiving' | 'sending' | 'waiting' | 'trying' | 'failed' | 'held' | 'stopped' | 'done';

/** One folder of one transfer. It takes the place of its children in the thread. */
export type FolderRow = {
  kind: 'folder';
  /** `<transferId>:<folder name>`. A transfer can hold 2 folders. */
  key: string;
  transferId: string;
  direction: 'in' | 'out';
  name: string;
  /** The totals of the whole folder, from `group`. Not the loaded count. */
  files: number;
  bytes: number;
  state: FolderState;
  at: number;
  children: ThreadItem[];
  /** The page holds fewer children than `files`. */
  cut: boolean;
};

/** A send of more than this count of loose files shows one pill. */
export const PILL_MIN = 4;

/**
 * The loose files of one transfer: one send call made them, so they are one
 * selection. It takes the place of its first file in the thread.
 */
export type PillRow = {
  kind: 'pill';
  /** `pill:<transferId>`. A transfer has at most 1 pill. */
  key: string;
  transferId: string;
  direction: 'in' | 'out';
  /** The loaded files. A cut item list gives fewer than the transfer holds. */
  items: ThreadItem[];
  /** The sum of the sizes of `items`. */
  bytes: number;
  /** From the transfer state and the item states, not from the first item. */
  state: FolderState;
  /** The count of items that read as failed. */
  failed: number;
  at: number;
};

export type Row = { kind: 'item'; item: ThreadItem } | FolderRow | PillRow;

function unknownRow(row: never): never {
  throw new Error(`unknown row kind: ${(row as { kind?: unknown }).kind}`);
}

/** The transfer of a row. */
export function rowTransferId(row: Row): string {
  switch (row.kind) {
    case 'item':
      return row.item.transferId;
    case 'folder':
    case 'pill':
      return row.transferId;
    default:
      return unknownRow(row);
  }
}

/** The React key of a row. It is unique on the page. */
export function rowKey(row: Row): string {
  switch (row.kind) {
    case 'item':
      return itemKey(row.item);
    case 'folder':
      return `folder:${row.key}`;
    case 'pill':
      return row.key;
    default:
      return unknownRow(row);
  }
}

const isLooseFile = (i: ThreadItem): boolean => i.type === 'file' && (i.group === null || i.group === undefined);

export type TreeNode = { kind: 'dir'; name: string; children: TreeNode[] } | { kind: 'file'; item: ThreadItem };

/** Where the files of a received folder are. */
export type FolderPlaces = 'library' | 'folder' | 'mixed' | 'library-failed';

const busy = (i: ThreadItem): boolean => i.state === 'receiving' || i.state === 'verifying';

export function folderState(children: ThreadItem[]): FolderState {
  const out = children[0]?.direction === 'out';
  const transfer = children[0]?.transferState;
  if (children.some(busy)) return out ? 'sending' : 'receiving';
  // The engine marks the items of a stopped send as failed. Stopped wins.
  if (children.some((c) => bubbleKind(c) === 'stopped') || (out && transfer === 'canceled')) return 'stopped';
  if (children.some((c) => bubbleKind(c) === 'failed')) return 'failed';
  if (children.some((c) => c.state === 'quarantined')) return 'held';
  if (children.some((c) => bubbleKind(c) === 'waiting')) return transfer === 'paused' ? 'trying' : 'waiting';
  // An inbound pending item is on its way. It does not wait for this device.
  if (children.some((c) => c.state === 'pending')) return out ? (transfer === 'active' ? 'sending' : 'waiting') : 'receiving';
  return 'done';
}

/**
 * Folds the children of each folder into one row, and the loose files of a
 * transfer with more than 3 of them into one pill. The order stays. A folder
 * row or a pill takes the place of its first item.
 */
export function groupThread(items: ThreadItem[]): Row[] {
  const rows: Row[] = [];
  const folders = new Map<string, FolderRow>();
  const loose = new Map<string, number>();
  for (const item of items) {
    if (isLooseFile(item)) loose.set(item.transferId, (loose.get(item.transferId) ?? 0) + 1);
  }
  const pills = new Map<string, PillRow>();
  for (const item of items) {
    if (isLooseFile(item) && (loose.get(item.transferId) ?? 0) >= PILL_MIN) {
      const pill = pills.get(item.transferId);
      if (pill !== undefined) {
        pill.items.push(item);
        continue;
      }
      const row: PillRow = {
        kind: 'pill',
        key: `pill:${item.transferId}`,
        transferId: item.transferId,
        direction: item.direction,
        items: [item],
        bytes: 0,
        state: 'done',
        failed: 0,
        at: item.at,
      };
      pills.set(item.transferId, row);
      rows.push(row);
      continue;
    }
    const g = item.group;
    if (g === null || g === undefined) {
      rows.push({ kind: 'item', item });
      continue;
    }
    const key = `${item.transferId}:${g.name}`;
    const found = folders.get(key);
    if (found !== undefined) {
      found.children.push(item);
      continue;
    }
    const row: FolderRow = {
      kind: 'folder',
      key,
      transferId: item.transferId,
      direction: item.direction,
      name: g.name,
      files: g.files,
      bytes: g.bytes,
      state: 'done',
      at: item.at,
      children: [item],
      cut: false,
    };
    folders.set(key, row);
    rows.push(row);
  }
  for (const f of folders.values()) {
    f.state = folderState(f.children);
    f.cut = f.children.length < f.files;
  }
  for (const p of pills.values()) {
    p.state = folderState(p.items);
    p.bytes = p.items.reduce((sum, i) => sum + (i.size ?? 0), 0);
    p.failed = p.items.filter((i) => bubbleKind(i) === 'failed').length;
  }
  return rows;
}

/**
 * The tree of a folder, from `group.rel`. The children sort by `rel`, because
 * the saved paths can arrive in an order that is not the manifest order.
 */
export function folderTree(children: ThreadItem[]): TreeNode[] {
  const rel = (i: ThreadItem): string => i.group?.rel ?? i.name ?? '';
  const sorted = [...children].sort((a, b) => (rel(a) < rel(b) ? -1 : rel(a) > rel(b) ? 1 : 0));
  const root: TreeNode[] = [];
  for (const item of sorted) {
    const parts = rel(item).split('/').filter(Boolean);
    let level = root;
    for (const dir of parts.slice(0, -1)) {
      let node = level.find((n): n is Extract<TreeNode, { kind: 'dir' }> => n.kind === 'dir' && n.name === dir);
      if (node === undefined) {
        node = { kind: 'dir', name: dir, children: [] };
        level.push(node);
      }
      level = node.children;
    }
    level.push({ kind: 'file', item });
  }
  return root;
}

/**
 * The staged files of a folder as minimal sent items, so `folderTree` builds
 * the tree of the review sheet. `path` is below the folder. `root` is the
 * folder, so that a row can ask for a thumbnail of the full path.
 */
export function pathsToThreadItems(paths: { path: string; size: number }[], root?: string): ThreadItem[] {
  return paths.map(({ path, size }, itemIndex) => ({
    transferId: '', itemIndex, direction: 'out', type: 'file', name: path.split('/').pop() ?? path, size, text: null,
    state: 'pending', destPath: root === undefined ? path : `${root}/${path}`,
    // A sent item shows its preview from sourcePath. destPath stays for the tree.
    sourcePath: root === undefined ? path : `${root}/${path}`, at: 0, transferState: 'queued', error: null,
    group: { name: '', rel: path, files: paths.length, bytes: 0 },
  }));
}

/** A path in Photos (iOS) or in the Android media store. Task 10 pins both formats. */
export function isLibraryPath(destPath: string | null): boolean {
  return destPath !== null && (destPath.startsWith('photos:') || destPath.startsWith('content://media/'));
}

/**
 * Where the files of a received folder went. null for a sent folder or a
 * folder that is not done. `mediaCount` is the number of children with a media
 * extension. The host counts them, because the extension list is in
 * `packages/platform`.
 */
export function folderPlaces(children: ThreadItem[], mediaCount: number): FolderPlaces | null {
  if (children.length === 0 || children.some((c) => c.direction !== 'in' || c.state !== 'done')) return null;
  const inLibrary = children.filter((c) => isLibraryPath(c.destPath)).length;
  if (inLibrary === children.length) return 'library';
  if (inLibrary > 0) return 'mixed';
  return mediaCount > 0 ? 'library-failed' : 'folder';
}

/** The "Saved to" line of a done received folder. null when a name is missing. */
export function savedLine(places: FolderPlaces | null, library?: string, saveFolder?: string): string | null {
  switch (places) {
    case 'library':
      return library ? `Saved to ${library}` : null;
    case 'mixed':
      return library && saveFolder ? `Saved to ${library} and ${saveFolder}` : null;
    case 'folder':
    case 'library-failed':
      return saveFolder ? `Saved to ${saveFolder}` : null;
    default:
      return null;
  }
}

/** `1 file`, `5 files`. The composer pill, the thread pill, and the review sheet use it. */
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** `12 files · 34.0 MB`. */
export function folderSub(row: Pick<FolderRow, 'files'>, size: string): string {
  return [plural(row.files, 'file', 'files'), size].filter(Boolean).join(' · ');
}

/**
 * The state word of a folder. null for a done folder: the saved line stands there.
 * `doneCount` replaces the count of children in state `done`.
 */
export function folderStateWord(row: Pick<FolderRow, 'state' | 'files' | 'children' | 'direction'>, doneCount?: number): string | null {
  const done = doneCount ?? row.children.filter((c) => c.state === 'done').length;
  const failed = row.children.filter((c) => bubbleKind(c) === 'failed').length;
  switch (row.state) {
    case 'receiving':
      return `Receiving ${done} of ${row.files}`;
    case 'sending':
      return `Sending ${done} of ${row.files}`;
    case 'waiting':
      return 'Waiting to send';
    case 'trying':
      return 'Trying again';
    case 'failed':
      return row.direction === 'out' ? `Couldn't send ${failed} of ${row.files}` : `${failed} of ${row.files} did not arrive`;
    case 'held':
      return 'Held back';
    case 'stopped':
      return 'Stopped';
    default:
      return null;
  }
}
