import React, { useCallback, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, Text, View, type ViewToken } from 'react-native';
import type { ThreadItem } from '@daak/core';
import { spacing, ui } from '../theme';
import { humanBytes } from '../screens/quarantine-facts';
import { folderSub, folderTree, pathsToThreadItems, type TreeNode } from '../screens/thread-groups';
import { BubbleFill, fillStyles } from './Bubble';
import { cleanName } from './clean-name';
import { Preview, type ThumbFor } from './Preview';

/** The rows that the list draws first. A 5000-file folder draws only a window. */
export const TREE_FIRST_ROWS = 20;
/** The preview box (56) and the row padding and border. Each row has this height. */
const ROW_H = 56 + 2 * spacing.md + 1;

type TreeRow =
  | { kind: 'dir'; key: string; path: string; name: string; depth: number; open: boolean; files: number }
  | { kind: 'file'; key: string; item: ThreadItem; depth: number };

const countFiles = (n: TreeNode): number => (n.kind === 'file' ? 1 : n.children.reduce((s, c) => s + countFiles(c), 0));

/** The rows of the open part of the tree, in order. A shut folder hides its children. */
function treeRows(list: TreeNode[], folded: ReadonlySet<string>, depth = 0, parent = ''): TreeRow[] {
  return list.flatMap((n): TreeRow[] => {
    if (n.kind === 'file') {
      return [{ kind: 'file', key: `f:${n.item.group?.rel ?? n.item.name}:${n.item.itemIndex}`, item: n.item, depth }];
    }
    const path = parent === '' ? n.name : `${parent}/${n.name}`;
    const open = !folded.has(path);
    const row: TreeRow = { kind: 'dir', key: `d:${path}`, path, name: n.name, depth, open, files: countFiles(n) };
    return [row, ...(open ? treeRows(n.children, folded, depth + 1, path) : [])];
  });
}

const plural = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
/** A folder name that is empty after the clean shows a placeholder. */
const dirName = (name: string) => cleanName(name) || 'folder';

/**
 * The files of one folder as a tree (design `add-sheet.html` screen 4). A
 * folder row has an arrow and opens or shuts. A file row has the preview or
 * the extension tile, the name, and the size. The list is virtual: it draws
 * only the rows near the screen, and only a viewable row asks for a thumbnail.
 */
export function FileTree({ items, maxHeight, thumb, sub, trail, fillOf }: {
  items: ThreadItem[];
  maxHeight: number;
  thumb?: ThumbFor;
  /** The line under the name. Default: the size. */
  sub?: (i: ThreadItem) => string;
  /** The words and buttons at the end of a file row. */
  trail?: (i: ThreadItem) => React.ReactNode;
  /** The percent fill of a file row, or null for no fill. */
  fillOf?: (i: ThreadItem) => number | null;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  // Only grows, as in the thread: a row that was on screen once keeps its thumbnail.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const tree = useMemo(() => folderTree(items), [items]);
  const rows = useMemo(() => treeRows(tree, folded), [tree, folded]);

  const toggle = (path: string) =>
    setFolded((f) => {
      const next = new Set(f);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  // FlatList needs one callback for its whole life.
  const onViewable = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    setSeen((prev) => {
      const fresh = viewableItems.map((v) => (v.item as TreeRow).key).filter((k) => !prev.has(k));
      return fresh.length === 0 ? prev : new Set([...prev, ...fresh]);
    });
  }).current;
  const layout = useCallback((_: unknown, index: number) => ({ length: ROW_H, offset: ROW_H * index, index }), []);

  const draw = ({ item: r }: { item: TreeRow }) => {
    const indent = { paddingLeft: r.depth * spacing.lg, height: ROW_H, minHeight: ROW_H };
    if (r.kind === 'dir') {
      return (
        <Pressable
          testID={`folder-dir-${r.path}`}
          accessibilityRole="button"
          accessibilityLabel={`Folder ${dirName(r.name)}`}
          accessibilityState={{ expanded: r.open }}
          onPress={() => toggle(r.path)}
          style={({ pressed }) => [ui.listRow, indent, pressed ? ui.pressed : null]}
        >
          <Text style={ui.hint}>{r.open ? '▾' : '▸'}</Text>
          <Text style={[ui.rowTitle, ui.fill]} numberOfLines={1} ellipsizeMode="middle">{`${dirName(r.name)}/`}</Text>
          <Text style={ui.rowSub} numberOfLines={1}>{plural(r.files)}</Text>
        </Pressable>
      );
    }
    const i = r.item;
    const id = i.group?.rel ?? i.name ?? 'file';
    const line = sub ? sub(i) : i.size === null ? '' : humanBytes(i.size);
    const pct = fillOf?.(i) ?? null;
    return (
      <View testID={`folder-file-${id}`} style={[ui.listRow, indent, pct !== null ? fillStyles.clip : null]}>
        {pct !== null ? <BubbleFill testID={`folder-file-fill-${id}`} progress={pct} failed={false} done={false} /> : null}
        <Preview item={i} visible={seen.has(r.key)} thumb={thumb} />
        <View style={ui.fill}>
          <Text style={ui.rowTitle} numberOfLines={1} ellipsizeMode="middle">{cleanName(i.name ?? 'file') || 'file'}</Text>
          {line !== '' ? <Text style={ui.rowSub} numberOfLines={1}>{line}</Text> : null}
        </View>
        {trail?.(i)}
      </View>
    );
  };

  return (
    <FlatList
      testID="file-tree"
      style={{ maxHeight }}
      data={rows}
      keyExtractor={(r) => r.key}
      renderItem={draw}
      extraData={seen}
      getItemLayout={layout}
      initialNumToRender={TREE_FIRST_ROWS}
      maxToRenderPerBatch={TREE_FIRST_ROWS}
      windowSize={5}
      onViewableItemsChanged={onViewable}
      viewabilityConfig={VIEWABLE}
      keyboardShouldPersistTaps="handled"
    />
  );
}

const VIEWABLE = { itemVisiblePercentThreshold: 10 };

/** The part of the window height that the review sheet body uses when a tree is open. */
export const REVIEW_BODY = 0.6;
/** The fixed height of the open folder header: the name, the count line, and the "Showing" line. */
export const FOLDER_HEAD_H = 96;

/**
 * The review sheet heights. Without a list, the scroll list keeps its old cap.
 * With the open folder tree or the list of loose files, the scroll list, the
 * open folder header, and the lists share one budget of REVIEW_BODY of the
 * window height. The two lists split their part when both show. The number of
 * files and folders does not change the budget, because every row outside the
 * two virtual lists is in the scroll list.
 */
export function reviewHeights(
  windowHeight: number,
  treeOpen: boolean,
  looseOpen = false,
): { scroll: number; tree: number; loose: number } {
  if (!treeOpen && !looseOpen) return { scroll: Math.min(320, windowHeight * 0.4), tree: 0, loose: 0 };
  const room = Math.max(0, windowHeight * REVIEW_BODY - (treeOpen ? FOLDER_HEAD_H : 0));
  const lists = Math.min(320, room * 0.6);
  const scroll = Math.min(320, room - lists);
  if (treeOpen && looseOpen) return { scroll, tree: lists / 2, loose: lists / 2 };
  return { scroll, tree: treeOpen ? lists : 0, loose: looseOpen ? lists : 0 };
}

/**
 * One staged folder in the review sheet: the name, the count, and the size.
 * With `files` (the paths below the folder) it also shows the tree. Without
 * them it shows only the count and the size. A list shorter than `count` (the
 * native cap) adds a line that says so. With `onToggle`, a tap on the name
 * opens or shuts the tree, and `open` says which.
 */
export function FolderReview({ name, count, bytes, files, root, thumb, maxHeight = 320, action, open = true, onToggle }: {
  name: string;
  count: number;
  bytes: number;
  files?: { path: string; size: number }[];
  root?: string;
  thumb?: ThumbFor;
  maxHeight?: number;
  /** The Remove button. */
  action?: React.ReactNode;
  /** Whether the tree shows. Default: true. */
  open?: boolean;
  /** Opens or shuts the tree. Without it the name is not a button. */
  onToggle?: () => void;
}) {
  const items = useMemo(() => (files ? pathsToThreadItems(files, root) : null), [files, root]);
  const title = dirName(name);
  const head = (
    <>
      {onToggle && items !== null ? <Text style={ui.hint}>{open ? '▾' : '▸'}</Text> : null}
      <View style={ui.fill}>
        <Text style={ui.rowTitle} numberOfLines={1} ellipsizeMode="middle">{title}</Text>
        <Text style={ui.rowSub} numberOfLines={1}>{folderSub({ files: count }, humanBytes(bytes))}</Text>
        {files && files.length < count ? (
          <Text style={ui.rowSub} numberOfLines={1}>{`Showing the first ${files.length} of ${count} files`}</Text>
        ) : null}
      </View>
    </>
  );
  return (
    <View>
      <View style={ui.listRow}>
        {onToggle && items !== null ? (
          <Pressable
            testID={`review-folder-${name}`}
            accessibilityRole="button"
            accessibilityLabel={`Folder ${title}`}
            accessibilityState={{ expanded: open }}
            onPress={onToggle}
            style={({ pressed }) => [ui.row, ui.fill, pressed ? ui.pressed : null]}
          >
            {head}
          </Pressable>
        ) : head}
        {action}
      </View>
      {items !== null && open ? <FileTree items={items} maxHeight={maxHeight} thumb={thumb} /> : null}
    </View>
  );
}
