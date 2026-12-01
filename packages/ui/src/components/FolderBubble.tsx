import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ui } from '../theme';
import { humanBytes } from '../screens/quarantine-facts';
import { folderStateWord, folderSub, plural, type FolderRow, type PillRow } from '../screens/thread-groups';
import type { ThreadItem } from '@daak/core';
import { BubbleFill, Quick, fillStyles, whenLabel } from './Bubble';

/** The bubble frame that a folder and a pill share. */
const styles = StyleSheet.create({
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  titleText: { flexShrink: 1 },
});

function GroupBubble({ testID, out, warn, fill, title, chevron, sub, shown, when, label, onPress, expanded, children }: {
  testID: string;
  out: boolean;
  warn: boolean;
  fill: { testID: string; pct: number; failed: boolean } | null;
  title: string;
  /** The open or closed mark after the title. */
  chevron?: string;
  sub: string | null;
  shown: string | null;
  when: string;
  label: string;
  onPress: () => void;
  expanded?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <View style={[ui.msg, out ? ui.msgOut : ui.msgIn]} testID={testID}>
      <View style={ui.msgLine}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={expanded === undefined ? undefined : { expanded }}
          onPress={onPress}
          style={({ pressed }) => [ui.bubble, out ? ui.bubbleOut : null, warn ? ui.bubbleWarn : null, fill ? fillStyles.clip : null, pressed ? ui.pressed : null]}
        >
          {fill ? <BubbleFill testID={fill.testID} progress={fill.pct} failed={fill.failed} done={false} /> : null}
          {chevron === undefined ? (
            <Text style={ui.rowTitle} numberOfLines={2}>{title}</Text>
          ) : (
            <View style={styles.titleLine}>
              <Text style={[ui.rowTitle, styles.titleText]} numberOfLines={2}>{title}</Text>
              <Text style={ui.hint}>{chevron}</Text>
            </View>
          )}
          {sub !== null ? <Text style={ui.hint}>{sub}</Text> : null}
          {shown !== null ? <Text style={warn ? ui.bubbleState : ui.hint}>{shown}</Text> : null}
          <Text style={ui.msgWhen}>{when}</Text>
        </Pressable>
      </View>
      <View style={ui.msgActions}>{children}</View>
    </View>
  );
}

/**
 * One bubble for a whole folder (design `msgFolderHTML`). It replaces the
 * bubbles of its files. A press on the bubble or on `Open` opens the folder
 * sheet. The bubble has no Retry: a retry is for one file, in the sheet.
 */
export function FolderBubble({ row, savedLine, onOpen, percentOf, onStopRunning, meta }: {
  row: FolderRow;
  savedLine: string | null;
  onOpen: (row: FolderRow) => void;
  /** The percent of one file, 0 to 100. The bubble fills by the number of files at 100. */
  percentOf?: (item: ThreadItem) => number | undefined;
  /** Stops a transfer that runs now. Shows the Stop sending control. */
  onStopRunning?: () => void;
  /** The speed text. It follows the file count while the folder fills. */
  meta?: string;
}) {
  const out = row.direction === 'out';
  const size = humanBytes(row.bytes);
  // A cut child list has unknown percents. Then the fill and the count stay off.
  const running = row.state === 'receiving' || row.state === 'sending';
  const fillOn = percentOf !== undefined && !row.cut && row.files > 0 && (running || row.state === 'failed');
  const doneCount = fillOn ? Math.min(row.files, row.children.filter((c) => percentOf(c) === 100).length) : undefined;
  const pct = doneCount === undefined ? 0 : Math.min(100, Math.floor((doneCount * 100) / row.files));
  const word = folderStateWord(row, doneCount);
  const warn = row.state === 'failed' || row.state === 'held';
  // A done received folder says where it went. A done sent folder says nothing.
  const line = word ?? (out ? null : savedLine);
  const shown = fillOn && running ? [`${doneCount} of ${row.files} files`, meta].filter(Boolean).join(' · ') : line;
  const waiting = row.state === 'waiting' || row.state === 'trying';
  const label = [
    `Folder ${row.name}`,
    `${row.files} ${row.files === 1 ? 'file' : 'files'}`,
    size,
    line === null ? '' : line.charAt(0).toLowerCase() + line.slice(1),
  ].filter(Boolean).join(', ');

  return (
    <GroupBubble
      testID={`bubble-folder-${row.key}`}
      out={out}
      warn={warn}
      fill={fillOn ? { testID: `bubble-fill-${row.key}`, pct, failed: row.state === 'failed' } : null}
      title={row.name}
      sub={folderSub(row, size)}
      shown={shown}
      when={waiting ? 'Waiting' : whenLabel(row.at)}
      label={label}
      onPress={() => onOpen(row)}
    >
      <Quick label={`Open ${row.name}`} text="Open" onPress={() => onOpen(row)} />
      {onStopRunning && running ? (
        <Quick label="Stop sending" text="Stop" testID={`thread-stop-${row.transferId}`} onPress={onStopRunning} />
      ) : null}
    </GroupBubble>
  );
}

/**
 * One bubble for the loose files of one send of more than 3 files (design
 * `thread-previews.html`). The title is `N files · <size>`. A press opens or closes it. The screen keeps the
 * open state and draws the item bubbles below it. The fill and the count use
 * the transfer state and the byte sum of the items, not the first item.
 */
export function PillBubble({ row, open, onToggle, percentOf, onStopRunning, meta }: {
  row: PillRow;
  open: boolean;
  onToggle: (row: PillRow) => void;
  /** The percent of one file, 0 to 100. */
  percentOf?: (item: ThreadItem) => number | undefined;
  /** Stops a transfer that runs now. Shows the Stop sending control. */
  onStopRunning?: () => void;
  /** The speed text. It follows the state word while the pill fills. */
  meta?: string;
}) {
  const out = row.direction === 'out';
  const n = row.items.length;
  const size = humanBytes(row.bytes);
  const running = row.state === 'receiving' || row.state === 'sending';
  const fillOn = percentOf !== undefined && row.bytes > 0 && (running || row.state === 'failed');
  const doneBytes = fillOn
    ? row.items.reduce((sum, i) => sum + ((i.size ?? 0) * Math.min(100, Math.max(0, percentOf(i) ?? 0))) / 100, 0)
    : 0;
  const pct = fillOn ? Math.min(100, Math.floor((doneBytes * 100) / row.bytes)) : 0;
  const doneCount = fillOn ? row.items.filter((c) => percentOf(c) === 100).length : undefined;
  const word = folderStateWord({ state: row.state, files: n, children: row.items, direction: row.direction }, doneCount);
  // The state word of a failed pill holds the count. A running pill adds it.
  const failedNote = row.failed > 0 && running ? `${row.failed} failed` : null;
  const shown = [word, failedNote, running ? meta : undefined].filter(Boolean).join(' · ') || null;
  const warn = row.state === 'failed' || row.state === 'held' || row.failed > 0;
  const waiting = row.state === 'waiting' || row.state === 'trying';
  // The grouped pill says "files" on every app, as the staging pill does (user ruling, wave 4).
  const title = [plural(n, 'file', 'files'), size].filter(Boolean).join(' · ');
  const label = [plural(n, 'file', 'files'), size, shown === null ? '' : shown.charAt(0).toLowerCase() + shown.slice(1)].filter(Boolean).join(', ');

  return (
    <GroupBubble
      testID={`bubble-pill-${row.transferId}`}
      out={out}
      warn={warn}
      fill={fillOn ? { testID: `bubble-fill-${row.key}`, pct, failed: row.state === 'failed' } : null}
      title={title}
      chevron={open ? '\u25B4' : '\u25BE'}
      sub={null}
      shown={shown}
      when={waiting ? 'Waiting' : whenLabel(row.at)}
      label={label}
      onPress={() => onToggle(row)}
      expanded={open}
    >
      {onStopRunning && running ? (
        <Quick label="Stop sending" text="Stop" testID={`thread-stop-${row.transferId}`} onPress={onStopRunning} />
      ) : null}
    </GroupBubble>
  );
}
