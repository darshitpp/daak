import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  Keyboard,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import type { DaakEvent, DeviceInfo, ThreadItem, TransferSummary } from '@daak/core';
import { useEngine } from '../EngineContext';
import { Bubble, bubbleKind } from '../components/Bubble';
import { FolderBubble, PillBubble } from '../components/FolderBubble';
import { FileTree, reviewHeights } from '../components/FileTree';
import { ChevronRightIcon, FileIcon, FolderIcon, PhotoIcon } from '../components/icons';
import { FolderSheet } from '../components/FolderSheet';
import { ChipThumb, memoThumbs, visibleKeys } from '../components/Preview';
import { Sheet } from '../components/Sheet';
import { focusNative } from '../components/focusNative';
import { AlbumPicker, type Album, type AlbumHost } from './AlbumPicker';
import { useToast } from '../components/Toast';
import { Btn, Empty, Note, ProgressBar, Status, deviceLabel, presenceOf, type DeviceNoun } from '../components/ds';
import type { InboxActions } from '../inbox-actions';
import { colors, control, radius, ui } from '../theme';
import { humanBytes } from './quarantine-facts';
import { useTransferSpeed } from '../state/speed';
import { deviceStatus, useDevice, useDevicesLoad } from '../state/store';
import { itemPercents } from '../state/progress';
import { EMPTY_THREAD, itemKey, mergeThread, prependOlder, type ThreadView } from './thread-merge';
import { folderPlaces, groupThread, pathsToThreadItems, plural, rowKey, rowTransferId, savedLine, type FolderRow, type PillRow, type Row } from './thread-groups';

/** A staged folder. With `list` (paths below the folder) the review sheet shows its tree. */
export type StagedFolder = { files: number; bytes: number; list?: { path: string; size: number }[] };

const PAGE = 50;
// More staged files, photos, and videos than this fold into one "N files" pill.
// A staged folder keeps its own chip. The composer must keep a fixed height.
const MAX_CHIPS = 3;
// How near the bottom (in points) still counts as "reading the newest items".
const NEAR_BOTTOM = 80;
// Events that can change this thread. transfer.item and transfer.done carry no
// peer id, so any of them refetches (spec 5.1 "Events"). The device and its
// status come from the live store (`useDevice`), not from a refetch.
const REFETCH_ON: ReadonlySet<DaakEvent['type']> = new Set<DaakEvent['type']>([
  'transfer.item',
  'transfer.done',
  'transfer.failed',
  'inbox.received',
  'outbox.queued',
]);

const base = (p: string): string => p.split(/[\\/]/).pop() ?? p;
/** The review sheet value for the loose list. A staged path is never empty. */
const LOOSE = '';
// The review sheet shows the staged album. The NUL byte keeps it apart from a path.
const ALBUM = '\u0000album';
/** Splits a file name into the stem and the extension. A leading dot is not an extension. */
export const splitExt = (name: string): [string, string] => {
  const i = name.lastIndexOf('.');
  return i <= 0 ? [name, ''] : [name.slice(0, i), name.slice(i)];
};
const errText = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);

/**
 * The inline warning for a folder pick that failed. The pick rejects before a
 * path exists, so the text says "this folder", not the folder name.
 */
export function folderPickError(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  if (m.startsWith('NO_SPACE:')) {
    const need = humanBytes(Number(m.slice('NO_SPACE:'.length)));
    return `Not enough space to prepare this folder. Free ${need !== '' ? need : 'some space'} and try again.`;
  }
  if (m === 'EMPTY') return 'This folder has no files to send.';
  if (m === 'NOT_DOWNLOADED') {
    return 'This folder has files that are not downloaded yet. Open the Files app, download the folder, and try again.';
  }
  return "Couldn't prepare this folder. Check that every file in it is on this device and try again.";
}

/**
 * One picked photo or video, by reference. The host makes the copy at send time.
 * `iCloud` is true for an album item that must download first.
 */
export type MediaRef = { token: string; name: string; size: number | null; iCloud?: boolean };

/** The photo picker of the host. `fits` tells if the whole selection fits the free space. */
export type MediaHost = {
  pick: () => Promise<MediaRef[]>;
  materialize: (token: string) => Promise<string>;
  fits: (refs: MediaRef[]) => Promise<boolean>;
  /**
   * Start a send in batches for a selection that does not fit. It resolves when the
   * first batch is copied. Without it the composer shows a toast for such a selection.
   */
  startLarge?: (peerId: string, refs: MediaRef[], opts?: { album?: boolean }) => Promise<void>;
  /**
   * The composer holds these refs now. The host must not give back their
   * access while the composer holds them, also when a large send ends.
   */
  hold?: (tokens: string[]) => void;
  /**
   * The refs left the composer. The composer calls this once for each held
   * token, also when startLarge takes the refs. The host gives back the
   * access (Android read grants) that no large send and no composer holds.
   * Best effort.
   */
  release?: (tokens: string[]) => Promise<void>;
};

/** The state of a large send. The fields are the same as the fields of the platform plan status. */
export type BatchRowStatus = {
  share: string;
  batch: number;
  of: number;
  paused: boolean;
  error?: 'NO_SPACE' | 'PLAN_LOST' | 'FAILED' | 'CANCELED';
  neededBytes?: number;
  /** The items after the current batch. */
  remaining: number;
  bytesDone: number;
  bytesTotal: number;
  /** The transfer of the current batch while it is on the wire. */
  transferId?: string;
  /** The items that could not be read and were left out. */
  skipped?: number;
};

/** The host side of the batch row. The host owns the driver. */
export type BatchHost = {
  status: (peerId: string) => BatchRowStatus | null;
  retry: (peerId: string) => Promise<void> | void;
  stop: (peerId: string) => Promise<void> | void;
  /** Calls `cb` with a peer id when the plan of that peer changes. Returns the unsubscribe function. */
  subscribe: (cb: (peerId: string) => void) => () => void;
  /**
   * The count of items that the ended plans of the peer left out. The call
   * clears it, so the screen tells the user once. Absent: no count.
   */
  takeSkipped?: (peerId: string) => number;
};

/** The body of a batch row that is paused. */
function batchBody(st: BatchRowStatus): string {
  if (st.error === 'NO_SPACE') {
    const need = st.neededBytes === undefined ? '' : humanBytes(st.neededBytes);
    return `Not enough space for this batch. Free ${need !== '' ? need : 'some space'} and tap Retry.`;
  }
  if (st.error === 'PLAN_LOST') return 'Some items can no longer be read. Pick them again.';
  if (st.error === 'CANCELED') return 'This batch was canceled.';
  return 'Daak could not send this batch.';
}

/** The inline warning for a large send that did not start. */
export function largeSendError(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  if (m === 'PLAN_BUSY') return 'A large send is already running for this device.';
  // The plan text can carry the count: `PLAN_TOO_LARGE: 1001 batches, ...`.
  if (m.startsWith('PLAN_TOO_LARGE')) return 'Too many photos for one send. Pick fewer.';
  if (m.startsWith('NO_SPACE')) return 'Not enough space to prepare these photos. Free some space and try again.';
  return 'Daak could not prepare a file for sending.';
}

/** The inline warning for a photo selection that failed to pick or to prepare. Null shows nothing. */
export function mediaError(e: unknown): string | null {
  const m = e instanceof Error ? e.message : '';
  if (m === 'E_PICK_BUSY') return null;
  if (m === 'E_TOO_MANY') return 'Too many items. Pick fewer.';
  if (m === 'E_SOURCE_GONE') return 'Some items can no longer be read. Pick them again.';
  if (m.startsWith('NO_SPACE:')) {
    const need = humanBytes(Number(m.slice('NO_SPACE:'.length)));
    return `Not enough space to prepare these photos. Free ${need !== '' ? need : 'some space'} and try again.`;
  }
  if (m === 'NOT_DOWNLOADED') {
    return 'Some photos are not downloaded yet. Open the Photos app, download them, and try again.';
  }
  return 'Daak could not prepare a file for sending.';
}

// The sent items of some photos, for the review list. A photo has no path, so the token is the preview key.
function refItems(refs: MediaRef[], offset = 0): ThreadItem[] {
  return pathsToThreadItems(refs.map((r) => ({ path: r.name, size: 0 }))).map((it, i) => ({
    ...it,
    itemIndex: offset + i,
    size: refs[i].size,
    destPath: null,
    // The host decodes a token that it gave out. No path exists yet.
    sourcePath: refs[i].token,
    // The token keeps two photos of one name apart.
    group: { name: '', rel: `${refs[i].name}:${refs[i].token}`.replace(/\//g, '_'), files: 0, bytes: 0 },
  }));
}

/** The composer, inside a keyboard avoiding view only when the host asks. */
function ComposerWrap({ avoid, children }: { avoid: boolean; children: React.ReactNode }) {
  return avoid ? (
    <KeyboardAvoidingView testID="thread-keyboard-avoiding" behavior="padding">{children}</KeyboardAvoidingView>
  ) : (
    <>{children}</>
  );
}

// A failure that needs the user to act. A success is a toast, not a result.
type Result = { title: string; body: string; retry?: boolean } | null;

/**
 * The card of one running send. It is a component because the speed hook must
 * not run inside `active.map`. Every transfer in `active` is running.
 */
function ActiveSendCard({
  s,
  live,
  name,
  onStop,
  stop,
}: {
  s: TransferSummary;
  live: { done: number; total: number } | undefined;
  name: string;
  onStop: () => void;
  /** False when a bubble of this transfer shows the Stop control. One Stop shows. */
  stop: boolean;
}) {
  const done = live?.done ?? s.bytesDone;
  const total = live?.total ?? s.bytesTotal;
  const known = done > 0 && total > 0;
  const pct = known ? Math.floor((done / total) * 100) : 0;
  const { text: speed } = useTransferSpeed(s.transferId, done, total, true);
  return (
    <View style={[ui.card, { marginHorizontal: 12, marginBottom: 8 }]} testID={`thread-active-${s.transferId}`}>
      <Text style={ui.h3}>{`Sending to ${name}`}</Text>
      <Text style={ui.hint}>
        {/* Daak sends text or files, never both: a send that is not text counts files. */}
        {[s.kind === 'text' ? plural(s.itemCount, 'item', 'items') : plural(s.itemCount, 'file', 'files'), humanBytes(total)].filter(Boolean).join(' · ')}
      </Text>
      <ProgressBar pct={pct} />
      <View style={ui.progMeta}>
        <Text style={[ui.hint, { flexShrink: 1 }]}>Sending over your Wi-Fi</Text>
        <View style={{ flexDirection: 'row', gap: 8, flexShrink: 1 }}>
          {speed === null ? null : (
            <Text style={ui.hint} numberOfLines={1} testID={`thread-speed-${s.transferId}`}>{speed}</Text>
          )}
          {known ? <Text style={ui.progN}>{pct + '%'}</Text> : null}
        </View>
      </View>
      {stop ? <Btn label="Stop sending" variant="danger" block testID={`thread-stop-${s.transferId}`} onPress={onStop} /> : null}
    </View>
  );
}

type PercentOf = (i: ThreadItem) => number | undefined;

/**
 * The percent of each item of one transfer. A finished transfer gives 100.
 * A cut item list gives undefined, so no fill shows.
 */
function percentsOf(items: ThreadItem[], bytesDone: number, finished: boolean): PercentOf {
  const map = itemPercents(items, bytesDone);
  if (map === null) return () => undefined;
  if (finished) return () => 100;
  return (i) => map.get(i.itemIndex);
}

/** The engine cut the item list of the send of this row. A folder sheet says it itself. */
function rowIsCut(r: Row): boolean {
  switch (r.kind) {
    case 'item':
      return r.item.truncated === true;
    case 'pill':
      return r.items.some((i) => i.truncated === true);
    case 'folder':
      return false;
    default: {
      const unknown: never = r;
      return unknown;
    }
  }
}

/** The row can show the Stop sending control of a running send. */
function canStopRow(r: Row): boolean {
  switch (r.kind) {
    case 'folder':
    case 'pill':
      return r.direction === 'out' && r.state === 'sending';
    case 'item':
      return r.item.direction === 'out' && bubbleKind(r.item) === 'file';
    default: {
      const unknown: never = r;
      return unknown;
    }
  }
}

/**
 * The speed of one transfer that has progress. It is a component, so the
 * speed hook runs once for each transfer and never in a loop. The children
 * get the speed text, or null during the warm-up.
 */
function TransferProgress({ transferId, done, total, running, children }: {
  transferId: string;
  done: number;
  total: number;
  running: boolean;
  children: (speedText: string | null) => React.ReactNode;
}) {
  const { text } = useTransferSpeed(transferId, done, total, running);
  return <>{children(text)}</>;
}

/**
 * The conversation with one paired device (design: `contact-detail`). It
 * replaces the Send, Inbox, and Transfers tabs.
 *
 * The device comes from `devices()`. `null` after the first load means the
 * engine does not list it: it was never paired, or it was removed. Then the
 * screen shows no history. `revoke_pairing` keeps the transfer rows, and a
 * queued row to a removed device never resolves.
 */
export function ThreadScreen({
  peerDeviceId,
  onBack,
  onPickFiles,
  actions,
  onOpenHeld,
  initialText = '',
  initialFiles = [],
  deviceNoun = 'phone',
  keyboardAvoiding = false,
  library,
  saveFolder,
  isMedia,
  onPickFolder,
  pickFilesOrFolders,
  folderStats,
  discardPickedCopy,
  pickLabel = 'Add files',
  addMenu = 'sheet',
  media,
  albums,
  batch,
  makeThumbnail,
}: {
  peerDeviceId: string;
  onBack: () => void;
  onPickFiles?: () => Promise<string[]>;
  actions?: InboxActions;
  onOpenHeld?: (r: { transferId: string; itemIndex: number }) => void;
  initialText?: string;
  initialFiles?: string[];
  deviceNoun?: DeviceNoun;
  keyboardAvoiding?: boolean;
  /** The media library of this device. Absent when the host saves no media there. */
  library?: 'Photos' | 'Gallery';
  /** The save folder name, as Settings shows it. */
  saveFolder?: string;
  /** True for a file name with a media extension. The host owns the list. */
  isMedia?: (name: string) => boolean;
  /**
   * The phone folder picker. It copies the folder and resolves the path of the
   * copy, or null on Cancel. When it is set, the add button is a paperclip with
   * a menu. When it is not set (macOS), the add button opens `onPickFiles`.
   */
  onPickFolder?: () => Promise<string | null>;
  /**
   * One picker for files and folders (iOS and macOS). It resolves the picked
   * files and folders, or null on Cancel. Each path is a private copy that
   * `discardPickedCopy` deletes, or the host gives no `discardPickedCopy`.
   * When it is set, the Add sheet has one Files or Folders row in place of the
   * Files row and the Folder row. When it is not set (Android), the sheet keeps
   * both rows, because one Android picker cannot return a file and a folder.
   */
  pickFilesOrFolders?: () => Promise<{ files: string[]; folders: string[] } | null>;
  /** The file count and the size of a folder. Null for a path that is not a folder. */
  /** The count and size of a folder. Task 10b adds `list`, the files below it, for the review tree. */
  folderStats?: (path: string) => Promise<StagedFolder | null>;
  /** Deletes a copy that `onPickFolder` made. */
  discardPickedCopy?: (path: string) => Promise<void>;
  /** The label of the add button when there is no folder menu. */
  pickLabel?: string;
  /**
   * The Add menu kind. `sheet` (the phones): the bottom sheet. `popover`
   * (macOS, design add-sheet.html "5 · Mac menu"): a small panel next to the
   * add button. The host chooses, so this screen has no platform check.
   */
  addMenu?: 'sheet' | 'popover';
  /** The photo picker. When it is set, the add menu has a Photos or Videos row. */
  media?: MediaHost;
  /**
   * The album verbs of the host. With `media.startLarge` the Photos or Videos
   * row opens the album picker. An album send always goes through `startLarge`.
   */
  albums?: AlbumHost;
  /** The state of a large send. When it is absent, the thread draws no batch row. */
  batch?: BatchHost;
  /** The thumbnail decoder of the host. When it is absent, a file shows the extension tile. */
  makeThumbnail?: (path: string) => Promise<string | null>;
}) {
  const engine = useEngine();
  const toast = useToast();
  const { height: windowHeight } = useWindowDimensions();
  // A device that the engine lists but has not paired is "not paired": the
  // engine refuses a send to it. Undefined until the store has its first list.
  const liveDevice = useDevice(peerDeviceId);
  const devicesLoad = useDevicesLoad();
  const device: DeviceInfo | null | undefined = !devicesLoad.loaded
    ? undefined
    : liveDevice !== undefined && liveDevice.paired === true ? liveDevice : null;
  // The thread read error, or else the device list error before the first list.
  const [threadError, setLoadError] = useState('');
  const loadError = threadError !== '' ? threadError : devicesLoad.loaded ? '' : devicesLoad.error;
  const [thread, setThread] = useState<ThreadView>(EMPTY_THREAD);
  const [summaries, setSummaries] = useState<TransferSummary[]>([]);
  const [progress, setProgress] = useState<Record<string, { done: number; total: number }>>({});
  const [paging, setPaging] = useState(false);
  const [text, setText] = useState(initialText);
  const [files, setFiles] = useState<string[]>(initialFiles);
  // The picked photos and videos. The copies are made at send time.
  const [mediaRefs, setMediaRefs] = useState<MediaRef[]>([]);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Result>(null);
  const [stopFor, setStopFor] = useState<string | null>(null);
  // What the review sheet shows: LOOSE (the loose files and photos, from the
  // pill) or the path of one staged folder (from its chip). null: closed.
  const [review, setReview] = useState<string | null>(null);
  const [sizes, setSizes] = useState<Record<string, number | null>>({});
  const [folderKey, setFolderKey] = useState<string | null>(null);
  // The open pills (`PillRow.key`) for this screen session. A pill starts
  // closed. Only a tap changes it: a new item or a receive does not.
  const [openPills, setOpenPills] = useState<ReadonlySet<string>>(() => new Set());
  // The staged folders: path to file count and size.
  const [folders, setFolders] = useState<Record<string, StagedFolder>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  // The popover place in the screen. The first value shows until the measure answers.
  const [popAt, setPopAt] = useState({ left: 12, bottom: 72, arrow: 17 });
  const rootRef = useRef<View>(null);
  const anchorRef = useRef<View>(null);
  const popRef = useRef<View>(null);
  // The popover height for the clamp. The first value is 2 rows; onLayout gives the real one.
  const popH = useRef(110);
  // Places the popover above the add button, inside the screen. The measure
  // gives the place of the button and of the screen in the window.
  const placePopover = () => {
    anchorRef.current?.measureInWindow((x, y, width, height) => {
      rootRef.current?.measureInWindow((rx, ry, rw, rh) => {
        if (alive.current) setPopAt(popoverPlace({ x, y, width, height }, { x: rx, y: ry, width: rw, height: rh }, popH.current));
      });
    });
  };
  const placeRef = useRef(placePopover);
  placeRef.current = placePopover;
  // When the popover opens, its View becomes the first responder, so Escape
  // reaches its onKeyDown (react-native-macos). A window resize places it again.
  useEffect(() => {
    if (addMenu !== 'popover' || !menuOpen) return undefined;
    focusNative(popRef.current);
    const sub = Dimensions.addEventListener('change', () => placeRef.current());
    return () => sub.remove();
  }, [addMenu, menuOpen]);
  const [albumsOpen, setAlbumsOpen] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  // The staged paths that are copies from `onPickFolder`. Only these are discarded.
  const copies = useRef<Set<string>>(new Set());
  // A new folder pick or a Cancel makes the earlier pick stale.
  const prepSeq = useRef(0);
  // The copies that a pending send reads. The unmount must not delete them.
  const inFlight = useRef<Set<string>>(new Set());

  const alive = useRef(true);

  // The batch row. The counter makes the screen read the status again.
  const [, setBatchTick] = useState(0);
  const [batchBusy, setBatchBusy] = useState(false);
  useEffect(() => {
    if (!batch) return undefined;
    return batch.subscribe((id) => { if (id === peerDeviceId) setBatchTick((n) => n + 1); });
  }, [batch, peerDeviceId]);
  const batchSt = batch ? batch.status(peerDeviceId) : null;
  const batchRunning = batchSt !== null && !batchSt.paused;
  // The status counts the finished batches only. The progress events of the
  // batch on the wire add the live bytes, so the bar and the speed move.
  const batchLive = batchSt?.transferId !== undefined ? progress[batchSt.transferId]?.done ?? 0 : 0;
  const batchDone = (batchSt?.bytesDone ?? 0) + batchLive;
  const batchSpeed = useTransferSpeed(batchSt?.share ?? '', batchDone, batchSt?.bytesTotal ?? 0, batchRunning).text;
  const batchPct = batchSt !== null && batchSt.bytesTotal > 0
    ? Math.round(Math.max(0, Math.min(1, batchDone / batchSt.bytesTotal)) * 100)
    : null;
  const batchCall = async (fn: ((peerId: string) => Promise<void> | void) | undefined) => {
    if (!fn || batchBusy) return;
    setBatchBusy(true);
    try { await fn(peerDeviceId); } catch { /* The status shows the result. */ }
    if (alive.current) { setBatchBusy(false); setBatchTick((n) => n + 1); }
  };

  // A closed screen has no toast. The provider is gone and its timer would never clear.

  const say = (message: string) => { if (alive.current) toast.show(message); };
  // Final review A4: an album plan leaves out the items that it cannot read.
  // The count goes when the plan ends, so tell the user once: when the plan
  // of this peer ends, or when the thread opens after it ended.
  const sayRef = useRef(say);
  sayRef.current = say;
  useEffect(() => {
    if (!batch?.takeSkipped) return undefined;
    const tell = () => {
      const n = batch.takeSkipped?.(peerDeviceId) ?? 0;
      if (n > 0) {
        sayRef.current(n === 1
          ? '1 item could not be read and was not sent.'
          : `${n} items could not be read and were not sent.`);
      }
    };
    tell();
    return batch.subscribe((id) => { if (id === peerDeviceId) tell(); });
  }, [batch, peerDeviceId]);
  const seq = useRef(0);
  const frame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const scroller = useRef<ScrollView>(null);
  const stick = useRef(true); // the user is near the bottom
  const metrics = useRef({ offset: 0, content: 0, view: 0 });
  const anchor = useRef<{ content: number; offset: number } | null>(null);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [page, all] = await Promise.all([
        engine.listThread(peerDeviceId, { limit: PAGE }),
        engine.listTransfers({ peerDeviceId, state: 'active' }),
      ]);
      // A newer request started after this one. Its answer wins.
      if (!alive.current || mine !== seq.current) return;
      setThread((prev) => mergeThread(prev, page));
      setSummaries(all);
      setLoadError('');
    } catch (e) {
      if (alive.current && mine === seq.current) setLoadError(errText(e, 'the engine did not answer'));
    }
  }, [engine, peerDeviceId]);

  // One refetch for each animation frame, however many events arrive.
  const schedule = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      void load();
    });
  }, [load]);

  useEffect(() => {
    alive.current = true;
    void load();
    const off = engine.on((e) => {
      if (e.type === 'transfer.progress') {
        setProgress((p) => ({ ...p, [e.transferId]: { done: e.bytesDone, total: e.bytesTotal } }));
      } else if (REFETCH_ON.has(e.type)) {
        schedule();
      }
    });
    return () => {
      alive.current = false;
      off();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [engine, load, schedule]);

  // Best effort. A copy that stays goes at the next start (sweepPickedCopies).
  const discard = useCallback((path: string) => {
    if (!copies.current.delete(path) || !discardPickedCopy) return;
    discardPickedCopy(path).catch(() => {});
  }, [discardPickedCopy]);

  // The tokens that this composer holds. A pick holds each new token once.
  // `release` gives each one back once, so the host count stays correct.
  const heldTokens = useRef<Set<string>>(new Set());

  // Best effort. A host error must not break the composer.
  const hold = (tokens: string[]) => {
    tokens.forEach((t) => heldTokens.current.add(t));
    if (tokens.length === 0 || !media?.hold) return;
    try {
      media.hold(tokens);
    } catch {
      // See above.
    }
  };
  const release = (tokens: string[]) => {
    const mine = tokens.filter((t) => heldTokens.current.delete(t));
    if (mine.length === 0 || !media?.release) return;
    try {
      media.release(mine).catch(() => {});
    } catch {
      // See above.
    }
  };

  // The staged copies go with the composer. The held refs give back their
  // access (the album tokens too), except the refs of a large send that is starting: `submit` gives
  // them back when it ends.
  const discardRef = useRef(discard);
  discardRef.current = discard;
  const releaseRef = useRef(release);
  releaseRef.current = release;
  const largeTokens = useRef<Set<string>>(new Set());
  useEffect(() => () => {
    for (const p of [...copies.current]) if (!inFlight.current.has(p)) discardRef.current(p);
    releaseRef.current([...heldTokens.current].filter((t) => !largeTokens.current.has(t)));
  }, []);

  const loadOlder = async () => {
    if (thread.olderCursor === null || paging) return;
    setPaging(true);
    // Read the place before the await. Set the anchor only when the page adds
    // items, so an empty or duplicate-only page leaves no stale anchor.
    const place = { content: metrics.current.content, offset: metrics.current.offset };
    try {
      const page = await engine.listThread(peerDeviceId, { limit: PAGE, before: thread.olderCursor });
      if (alive.current) {
        const next = prependOlder(thread, page);
        if (next.items.length > thread.items.length) anchor.current = place;
        setThread((prev) => prependOlder(prev, page));
      }
    } catch (e) {
      if (alive.current) setLoadError(errText(e, 'the engine did not answer'));
    } finally {
      if (alive.current) setPaging(false);
    }
  };

  // Thumbnails. One decode for each file while the screen is open. A row asks
  // for its thumbnail only after it was on screen once. The thread is a
  // ScrollView, so the rows report their layout and the scroll gives the
  // viewport. `seen` only grows, so a state change happens only when a new row
  // comes into view.
  const thumb = useMemo(() => (makeThumbnail ? memoThumbs(makeThumbnail) : undefined), [makeThumbnail]);
  const boxes = useRef(new Map<string, { y: number; h: number }>());
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const checkSeen = () => {
    const { offset, view } = metrics.current;
    if (!thumb || view <= 0) return;
    const now = visibleKeys(boxes.current, offset, view);
    setSeen((prev) => {
      const fresh = [...now].filter((k) => !prev.has(k));
      return fresh.length === 0 ? prev : new Set([...prev, ...fresh]);
    });
  };
  const rowLayout = (key: string) => (e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    boxes.current.set(key, { y, h: height });
    checkSeen();
  };

  const onScroll = (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
    metrics.current = { offset: contentOffset.y, content: contentSize.height, view: layoutMeasurement.height };
    stick.current = contentSize.height - (contentOffset.y + layoutMeasurement.height) <= NEAR_BOTTOM;
    checkSeen();
    if (contentOffset.y <= 40) void loadOlder();
  };

  // A new page above keeps the reader's place. A new item below follows the
  // newest only when the reader was already at the bottom, so a resize or a
  // rotation while the reader scrolls up does not move the list.
  const onContentSize = (_w: number, h: number) => {
    const a = anchor.current;
    if (a !== null) {
      anchor.current = null;
      scroller.current?.scrollTo({ y: a.offset + (h - a.content), animated: false });
    } else if (stick.current) {
      scroller.current?.scrollToEnd({ animated: false });
    }
    metrics.current.content = h;
  };

  // A picked album stays staged as one chip. `owned` is the tokens that this
  // album holds: a token that a photo chip holds is not in it.
  const [stagedAlbum, setStagedAlbum] = useState<{ album: Album; refs: MediaRef[]; owned: string[] } | null>(null);
  const stagedAlbumRef = useRef(stagedAlbum);
  stagedAlbumRef.current = stagedAlbum;

  const name = device ? deviceLabel(device) : 'this device';
  const canSend = device != null && (files.length > 0 || mediaRefs.length > 0 || stagedAlbum !== null || text.trim() !== '') && !sending && !preparing;

  const fileSizes = actions?.fileSizes;
  // Sizes load while the review sheet is open, once for each path that has no size yet.
  // A rejected call records `null` for the paths, so the effect does not ask again.
  useEffect(() => {
    if (review === null || !fileSizes) return undefined;
    const missing = files.filter((p) => !(p in sizes) && !(p in folders));
    if (missing.length === 0) return undefined;
    let live = true;
    const record = (got: (number | null)[] | null) => {
      if (!live) return;
      setSizes((s) => {
        const next = { ...s };
        missing.forEach((p, i) => { next[p] = got?.[i] ?? null; });
        return next;
      });
    };
    fileSizes(missing).then(record, () => record(null));
    return () => { live = false; };
  }, [review, files, fileSizes, sizes, folders]);

  // The loose files and the photos and videos: every staged item that is not a folder.
  // The review sheet lists them as minimal sent items in the folder tree, so the list is virtual.
  // `owners[i]` is the path or the photo of item i. A photo has no path, so its preview asks the host with the token.
  const loose = useMemo(() => {
    const paths = files.filter((p) => !folders[p]);
    const flat = (name: string) => name.replace(/\//g, '_');
    const items: ThreadItem[] = [
      ...pathsToThreadItems(paths.map((p) => ({ path: p, size: 0 }))).map((it, i) => ({
        ...it,
        size: typeof sizes[paths[i]] === 'number' ? (sizes[paths[i]] as number) : null,
        // The full path keeps two files of one name in two folders apart.
        group: { name: '', rel: flat(paths[i]), files: 0, bytes: 0 },
      })),
      ...refItems(mediaRefs, paths.length),
    ];
    const owners: ({ path: string } | { ref: MediaRef })[] = [...paths.map((path) => ({ path })), ...mediaRefs.map((ref) => ({ ref }))];
    return { items, owners };
  }, [files, folders, mediaRefs, sizes]);
  const folded = loose.items.length > MAX_CHIPS;

  // The review sheet (design add-sheet.html "4 · Folder review"). It shows the
  // loose list, or one folder. It ends when that part is empty or removed, so
  // staging again shows the chip and does not open the sheet.
  const reviewDir = review !== null && review !== LOOSE && review !== ALBUM && files.includes(review) ? folders[review] : undefined;
  const albumItems = useMemo(() => (stagedAlbum ? refItems(stagedAlbum.refs) : []), [stagedAlbum]);
  const reviewShown = review === LOOSE ? loose.items.length > 0
    : review === ALBUM ? stagedAlbum !== null
    : reviewDir !== undefined;
  useEffect(() => {
    if (review !== null && !reviewShown) setReview(null);
  }, [review, reviewShown]);
  const dirItems = useMemo(
    () => (reviewDir?.list !== undefined && review !== null ? pathsToThreadItems(reviewDir.list, review) : null),
    [reviewDir, review],
  );
  const heights = reviewHeights(windowHeight, dirItems !== null, review === LOOSE || review === ALBUM);
  // The head: the count and the total of the loose list, or the folder name and "N files · size".
  // A photo or a file with no size makes the total unknown. The head then shows no total.
  const looseKnown = loose.items.every((i) => typeof i.size === 'number');
  // The review Send sends everything that is staged. When the sheet shows only a
  // part of it (another folder, the loose files, or a note), the label says so.
  const reviewAll = text.trim() === '' && (review === LOOSE
    ? files.every((p) => !folders[p]) && stagedAlbum === null
    : review === ALBUM
      ? files.length === 0 && mediaRefs.length === 0
      : files.length === 1 && mediaRefs.length === 0 && stagedAlbum === null);
  const reviewTitle = review === LOOSE ? plural(loose.items.length, 'file', 'files')
    : review === ALBUM ? (stagedAlbum?.album.name ?? '')
    : review !== null ? base(review) : '';
  const reviewSub = review === LOOSE
    ? (looseKnown ? humanBytes(loose.items.reduce((a, i) => a + (i.size as number), 0)) : '')
    : review === ALBUM ? plural(albumItems.length, 'item', 'items')
    : reviewDir !== undefined ? [plural(reviewDir.files, 'file', 'files'), humanBytes(reviewDir.bytes)].filter(Boolean).join(' · ') : '';

  // Marks each path that is a folder. A path that is not a folder gets no entry.
  const measure = async (paths: string[]) => {
    if (!folderStats) return;
    const got = await Promise.all(paths.map((p) => folderStats(p).catch(() => null)));
    if (!alive.current) return;
    const found: Record<string, StagedFolder> = {};
    const empty: string[] = [];
    paths.forEach((p, i) => {
      const g = got[i];
      if (g && g.files === 0) empty.push(p);
      else if (g) found[p] = g;
    });
    if (Object.keys(found).length > 0) setFolders((f) => ({ ...f, ...found }));
    // The engine skips or refuses an empty folder. Refuse it here, with its name.
    if (empty.length > 0) {
      setFiles((f) => f.filter((x) => !empty.includes(x)));
      setPickError(`"${base(empty[empty.length - 1])}" has no files to send.`);
    }
  };

  const remove = (p: string) => {
    setFiles((f) => f.filter((x) => x !== p));
    setFolders((f) => {
      if (!(p in f)) return f;
      const next = { ...f };
      delete next[p];
      return next;
    });
    discard(p);
  };

  // Opens the Add menu. The popover sits above the add button: the measure
  // gives the place of the button in the screen.
  const openMenu = () => {
    Keyboard.dismiss();
    setMenuOpen(true);
    if (addMenu === 'popover') placePopover();
  };

  const pick = () => {
    setMenuOpen(false);
    if (!onPickFiles) return;
    setPickError(null);
    // A picker that rejects leaves the composer usable. Both native pickers
    // resolve an empty list on Cancel.
    // The picker is modal, so `files` cannot change while it is open. The toast
    // says the total count, as the design does ("{n} file(s) ready").
    void onPickFiles()
      .then((picked) => {
        const next = [...files, ...picked.filter((p) => !files.includes(p))];
        if (next.length === files.length) return;
        setFiles(next);
        say(`${plural(next.length, 'file', 'files')} ready`);
        // The macOS panel can also pick a folder. A phone file picker cannot,
        // so a phone makes no bridge call for each file.
        if (!onPickFolder) void measure(picked.filter((p) => !files.includes(p)));
      })
      .catch(() => {});
  };

  // Resolves false when the system picker was cancelled (an empty list), so the
  // album screen can stay. It resolves true for a pick and for an error.
  const pickMedia = (): Promise<boolean> => {
    setMenuOpen(false);
    if (!media) return Promise.resolve(true);
    setPickError(null);
    return media.pick()
      .then((picked) => {
        const fresh = [...new Map(picked.map((r) => [r.token, r])).values()]
          .filter((r) => !heldTokens.current.has(r.token));
        hold(fresh.map((r) => r.token));
        // A closed screen keeps no refs, so their access goes now.
        if (!alive.current) {
          release(fresh.map((r) => r.token));
          return true;
        }
        setMediaRefs((cur) => {
          const next = [...cur, ...fresh.filter((r) => !cur.some((c) => c.token === r.token))];
          return next.length === cur.length ? cur : next;
        });
        return picked.length > 0;
      })
      .catch((e) => {
        if (alive.current) setPickError(mediaError(e));
        return true;
      });
  };

  // An album goes to the batch path as a whole. The picker closes when the
  // first batch starts. An error shows under the composer.
  const canAlbums = albums !== undefined && media?.startLarge !== undefined;
  const openAlbums = () => {
    setMenuOpen(false);
    setPickError(null);
    setAlbumsOpen(true);
  };
  // A photo chip gives back its photos. A photo that the staged album holds too
  // stays held: the album owns it from now on and gives it back with the album.
  const releasePhotos = (tokens: string[]) => {
    const cur = stagedAlbumRef.current;
    const inAlbum = new Set(cur?.refs.map((r) => r.token));
    const moved = tokens.filter((t) => inAlbum.has(t) && !cur?.owned.includes(t));
    if (cur && moved.length > 0) {
      const next = { ...cur, owned: [...cur.owned, ...moved] };
      stagedAlbumRef.current = next;
      setStagedAlbum(next);
    }
    release(tokens.filter((t) => !inAlbum.has(t)));
  };
  const removeAlbum = () => {
    const cur = stagedAlbumRef.current;
    if (!cur) return;
    stagedAlbumRef.current = null;
    setStagedAlbum(null);
    release(cur.owned);
  };
  const stageAlbum = (album: Album, albumRefs: MediaRef[]) => {
    if (sendingRef.current || !alive.current) return;
    removeAlbum();
    const owned = [...new Set(albumRefs.map((r) => r.token))].filter((t) => !heldTokens.current.has(t));
    hold(owned);
    const next = { album, refs: albumRefs, owned };
    stagedAlbumRef.current = next;
    setStagedAlbum(next);
  };

  // The merged picker of iOS and macOS. iOS copies each pick first, so Send
  // waits for the copy, as it does for the Folder row.
  const pickAnything = () => {
    setMenuOpen(false);
    if (!pickFilesOrFolders || preparing) return;
    const mine = ++prepSeq.current;
    const stale = () => !alive.current || mine !== prepSeq.current;
    setPickError(null);
    setPreparing(true);
    void (async () => {
      try {
        const picked = await pickFilesOrFolders();
        if (picked === null) return;
        const all = [...picked.files, ...picked.folders];
        all.forEach((p) => copies.current.add(p));
        const stats = folderStats
          ? await Promise.all(picked.folders.map((p) => folderStats(p).catch(() => null)))
          : picked.folders.map(() => null);
        if (stale()) {
          all.forEach(discard);
          return;
        }
        const found: Record<string, StagedFolder> = {};
        const good = [...picked.files];
        let error: string | null = null;
        for (const [i, p] of picked.folders.entries()) {
          const s = stats[i];
          if (folderStats && (!s || s.files === 0)) {
            // A copy that cannot be measured is not a usable folder (see pickFolder).
            discard(p);
            error = folderPickError(new Error(s ? 'EMPTY' : 'E_COPY'));
            continue;
          }
          if (s) found[p] = s;
          good.push(p);
        }
        if (error !== null) setPickError(error);
        if (Object.keys(found).length > 0) setFolders((f) => ({ ...f, ...found }));
        const fresh = good.filter((p) => !files.includes(p));
        if (fresh.length === 0) return;
        setFiles((f) => [...f, ...fresh.filter((p) => !f.includes(p))]);
        // A folder is not a file, so a pick with a folder counts items.
        say(fresh.length === 1 && found[fresh[0]]
          ? 'Folder staged'
          : fresh.some((p) => found[p]) ? `${plural(fresh.length, 'item', 'items')} ready` : `${plural(fresh.length, 'file', 'files')} ready`);
      } catch (e) {
        if (!stale()) setPickError(folderPickError(e));
      } finally {
        if (!stale()) setPreparing(false);
      }
    })();
  };

  // The phone copies the folder first (design F4). Send waits for the copy.
  const pickFolder = () => {
    setMenuOpen(false);
    if (!onPickFolder || preparing) return;
    const mine = ++prepSeq.current;
    const stale = () => !alive.current || mine !== prepSeq.current;
    setPickError(null);
    setPreparing(true);
    void (async () => {
      try {
        const path = await onPickFolder();
        if (path === null) return;
        copies.current.add(path);
        const stats = folderStats ? await folderStats(path).catch(() => null) : null;
        if (stale()) {
          discard(path);
          return;
        }
        // A copy that cannot be measured is not a usable folder. Plain-file
        // staging would send a directory to `fileSizes`.
        if (folderStats && !stats) {
          discard(path);
          throw new Error('E_COPY');
        }
        if (stats) setFolders((f) => ({ ...f, [path]: stats }));
        setFiles((f) => (f.includes(path) ? f : [...f, path]));
        say('Folder staged');
      } catch (e) {
        if (!stale()) setPickError(folderPickError(e));
      } finally {
        if (!stale()) setPreparing(false);
      }
    })();
  };

  // The copy cannot stop. The composer drops it and discards it when it arrives.
  const cancelPrepare = () => {
    prepSeq.current += 1;
    setPreparing(false);
  };

  // A second press in the same tick must not start a second send.
  const sendingRef = useRef(false);

  const submit = async () => {
    if (device == null || !canSend || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setResult(null);
    setPickError(null);
    const note = text.trim();
    // Take the staged photos now. A pick or a removal later does not change this send.
    const sentRefs = mediaRefs;
    const sentTokens = new Set(sentRefs.map((r) => r.token));
    // The staged album sends last. A photo that a photo chip and the album both
    // hold keeps its access until the album is sent.
    const sentAlbum = stagedAlbum;
    const shared = sentAlbum === null ? [] : [...new Set(sentAlbum.refs.map((r) => r.token))].filter((t) => sentTokens.has(t));
    const albumTokens = sentAlbum === null ? [] : [...sentAlbum.owned, ...shared];
    // True when startLarge took the album. Then the driver owns it.
    let albumHandedOff = false;
    // The copies of the picked photos. One send reads them with the plain files.
    const made: string[] = [];
    const dropMade = () => made.forEach(discard);
    let sendFiles = files;
    // True when the photos go to startLarge after the plain files and the note.
    let large = false;
    // True when startLarge took the refs. Then the driver owns them.
    let handedOff = false;
    try {
      // The unmount cleanup must not release the album while Send runs.
      albumTokens.forEach((t) => largeTokens.current.add(t));
      if (sentRefs.length > 0 && media) {
        let ok = false;
        let fitError: unknown = null;
        try { ok = await media.fits(sentRefs); } catch (e) { fitError = e ?? new Error('fits'); }
        if (fitError === null && !ok && media.startLarge) {
          large = true;
          // The unmount cleanup must not release these refs while the plain
          // files and the note send. The final block below gives them back.
          sentTokens.forEach((t) => largeTokens.current.add(t));
        } else if (fitError !== null || !ok) {
          say(fitError !== null ? 'Daak could not prepare a file for sending.' : 'Large selection is not supported yet');
          if (alive.current && fitError !== null) setPickError('Daak could not prepare a file for sending.');
          return;
        }
        if (!large) try {
          for (const r of sentRefs) {
            const path = await media.materialize(r.token);
            copies.current.add(path);
            made.push(path);
            if (!alive.current) {
              dropMade();
              return;
            }
          }
        } catch (e) {
          dropMade();
          if (alive.current) setPickError(mediaError(e) ?? 'Daak could not prepare a file for sending.');
          return;
        }
        if (!large) sendFiles = [...files, ...made];
      }
      if (large && sentAlbum !== null) {
        if (alive.current) setPickError('Send the album and the large photo selection one after the other.');
        return;
      }
      // The engine reports queued: true for every send. The words come from the
      // presence of the peer at the time of the send.
      const waiting = presenceOf(device).rank >= 2;
      try {
        // Files first, then the note. send() takes one kind in each call. Each
        // part leaves the composer as soon as the engine accepts it, so a failed
        // note does not send the files again.
        if (sendFiles.length > 0) {
          const sent = sendFiles.filter((p) => copies.current.has(p));
          sent.forEach((p) => inFlight.current.add(p));
          try {
            await engine.send({ peerDeviceId, files: sendFiles });
          } finally {
            sent.forEach((p) => inFlight.current.delete(p));
            // A closed screen cannot show the chip again, so its copies go now.
            if (!alive.current) sent.forEach(discard);
          }
          // The engine staged the files before it resolved, so the copies can go.
          sendFiles.forEach(discard);
          setFiles([]);
          // In large mode the refs leave only after startLarge works (below).
          if (!large) {
            setMediaRefs((cur) => cur.filter((r) => !sentTokens.has(r.token)));
            // The engine has its own copies now. The sources are not needed.
            releasePhotos([...sentTokens]);
          }
          setSizes({});
          setFolders({});
        }
        if (note !== '') {
          await engine.send({ peerDeviceId, text: note });
          setText('');
        }
        if (large && media?.startLarge) {
          try {
            await media.startLarge(peerDeviceId, sentRefs);
          } catch (e) {
            if (alive.current) setPickError(largeSendError(e));
            return;
          }
          handedOff = true;
          setMediaRefs((cur) => cur.filter((r) => !sentTokens.has(r.token)));
          // The refs left the composer. The host keeps the access that the
          // large send holds.
          release([...sentTokens]);
        }
        if (sentAlbum !== null && media?.startLarge) {
          try {
            await media.startLarge(peerDeviceId, sentAlbum.refs, { album: true });
          } catch (e) {
            if (alive.current) setPickError(largeSendError(e));
            return;
          }
          albumHandedOff = true;
          // Release may have copied the album object, so compare the refs.
          if (stagedAlbumRef.current?.refs === sentAlbum.refs) stagedAlbumRef.current = null;
          setStagedAlbum((c) => (c?.refs === sentAlbum.refs ? null : c));
          release(albumTokens);
        }
        say(waiting ? `Will send when ${name} is back` : `Sent to ${name}`);
        stick.current = true;
      } catch (e) {
        // A failed send keeps the staged photos. The next Send makes new copies.
        dropMade();
        setResult({
          title: 'That send did not go through',
          body: errText(e, 'The engine refused the send.'),
          retry: true,
        });
      } finally {
        schedule();
      }
      } finally {
      sendingRef.current = false;
      if (alive.current) setSending(false);
      albumTokens.forEach((t) => largeTokens.current.delete(t));
      // A closed screen keeps no album, so its access goes now.
      if (sentAlbum !== null && !albumHandedOff && !alive.current) release(albumTokens);
      if (large) {
        sentTokens.forEach((t) => largeTokens.current.delete(t));
        // The refs stay in the composer when startLarge did not take them. A
        // closed screen keeps no refs, so their access goes now.
        if (!handedOff && !alive.current) release([...sentTokens]);
      }
    }
  };

  const stop = async () => {
    const id = stopFor;
    setStopFor(null);
    if (id === null) return;
    try {
      await engine.cancel(id);
      say('Sending stopped');
    } catch (e) {
      setResult({ title: 'Sending did not stop', body: errText(e, 'The engine refused.') });
    }
    schedule();
  };

  // A queued bubble has sent nothing yet. Stop cancels at once (design).
  const stopWaiting = async (transferId: string) => {
    try {
      await engine.cancel(transferId);
      say('Stopped');
    } catch (e) {
      setResult({ title: 'Sending did not stop', body: errText(e, 'The engine refused.') });
    }
    schedule();
  };

  const retry = async (transferId: string) => {
    try {
      await engine.retry(transferId);
      // The task order: the app shows the design success word after a Retry.
      say(`Sent to ${name}`);
    } catch (e) {
      setResult({ title: 'Try again did not work', body: errText(e, 'The engine refused.') });
    }
    schedule();
  };

  const header = (
    <View style={ui.appbar}>
      <Pressable
        testID="thread-back"
        accessibilityRole="button"
        accessibilityLabel="Go back"
        accessibilityHint="Back to the device list"
        onPress={onBack}
        style={ui.iconbtn}
      >
        <Text style={ui.appbarGlyph}>‹</Text>
      </Pressable>
      <View style={ui.fill}>
        <Text style={ui.h3} numberOfLines={1} accessibilityRole="header">{device ? name : 'Conversation'}</Text>
        {device ? <Status tone={presenceOf(device).tone} label={presenceOf(device).label} /> : null}
      </View>
    </View>
  );

  if (device === undefined && loadError === '') {
    return <View style={ui.screen}>{header}</View>;
  }

  if (device === null) {
    return (
      <View style={ui.screen}>
        {header}
        <View style={ui.pad}>
          <View testID="thread-not-paired">
            <Empty
              title="Not paired any more"
              body="This device is not in your list. Pair it again to send to it."
              action={<Btn label="Back to devices" onPress={onBack} testID="thread-not-paired-back" />}
            />
          </View>
        </View>
      </View>
    );
  }

  // A folder chip has two targets: the name opens the review sheet, the x removes the folder.
  const folderChip = (p: string) => (
    <View key={p} style={ui.chip}>
      <Pressable
        onPress={() => { Keyboard.dismiss(); setReview(p); }}
        accessibilityRole="button"
        accessibilityLabel={`Review ${base(p)}`}
        testID={`open-${base(p)}`}
      >
        <Text style={ui.chipLabel} numberOfLines={1}>
          {`${base(p)} · ${plural(folders[p].files, 'file', 'files')}`}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => remove(p)}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${base(p)}`}
        testID={`remove-${base(p)}`}
        hitSlop={8}
      >
        <Text style={ui.chipLabelOn}>×</Text>
      </Pressable>
    </View>
  );

  // An album chip has two targets: the name opens the review sheet, the x removes the album.
  const albumChip = (a: { album: Album; refs: MediaRef[] }) => (
    <View style={ui.chip} testID="chip-album">
      <Pressable
        onPress={() => { Keyboard.dismiss(); setReview(ALBUM); }}
        accessibilityRole="button"
        accessibilityLabel={`Review album ${a.album.name}`}
        testID="open-album"
      >
        <Text style={ui.chipLabel} numberOfLines={1}>
          {`${a.album.name} · ${plural(a.refs.length, 'item', 'items')}`}
        </Text>
      </Pressable>
      <Pressable
        onPress={removeAlbum}
        disabled={sending}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${a.album.name}`}
        testID="remove-album"
        hitSlop={8}
      >
        <Text style={ui.chipLabelOn}>×</Text>
      </Pressable>
    </View>
  );

  // A photo leaves the staging and gives back its access.
  const removeMedia = (r: MediaRef) => {
    setMediaRefs((cur) => cur.filter((x) => x.token !== r.token));
    releasePhotos([r.token]);
  };

  // Remove in the foot of the loose list: every loose file and photo goes.
  // The photos give back their access, as the chip does. A folder stays.
  const removeAllLoose = () => {
    files.filter((p) => !folders[p]).forEach(remove);
    const tokens = mediaRefs.map((r) => r.token);
    setMediaRefs([]);
    releasePhotos(tokens);
  };

  // The Remove button of one loose row in the review sheet.
  const removeLoose = (i: ThreadItem) => {
    const o = loose.owners[i.itemIndex];
    if (o === undefined) return null;
    return 'path' in o ? (
      <Btn label="Remove" accessibilityLabel={`Remove ${base(o.path)}`} size="sm" variant="quiet" testID={`review-remove-${base(o.path)}`} onPress={() => remove(o.path)} />
    ) : (
      <Btn
        label="Remove"
        accessibilityLabel={`Remove ${o.ref.name}`}
        size="sm"
        variant="quiet"
        disabled={sending}
        testID={`review-remove-media-${o.ref.token}`}
        onPress={() => removeMedia(o.ref)}
      />
    );
  };

  // The chip is a View. Only the x removes the file, as in the folder chip.
  const removeChip = (p: string) => folders[p] ? folderChip(p) : (
    <View key={p} style={ui.chip} testID={`chip-${base(p)}`}>
      <ChipThumb item={loose.items[files.filter((f) => !folders[f]).indexOf(p)]} thumb={thumb} />
      <Text style={ui.chipLabel} numberOfLines={1}>
        {base(p)}
      </Text>
      <Pressable
        onPress={() => remove(p)}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${base(p)}`}
        testID={`remove-${base(p)}`}
        hitSlop={8}
      >
        <Text style={ui.chipLabelOn}>×</Text>
      </Pressable>
    </View>
  );

  const active = summaries.filter((s) => s.direction === 'out' && s.state === 'active');

  // The thread item verbs. A bubble and a row of the folder sheet share them.
  const preview = actions?.open
    ? (i: ThreadItem) => {
        const open = actions.open;
        // Ruling: a Preview that no app can open is a toast.
        const noApp = () => say('This device cannot open files.');
        if (open && i.destPath !== null) {
          void open(i.destPath).then((ok) => { if (!ok) noApp(); }, noApp);
        }
      }
    : undefined;
  const share = actions?.share
    ? (i: ThreadItem) => { if (i.destPath !== null) actions.share?.([i.destPath]); }
    : undefined;
  const canShare = (i: ThreadItem): boolean => i.destPath === null || (actions?.canShare?.(i.destPath) ?? true);
  const openHeld = onOpenHeld ? (i: ThreadItem) => onOpenHeld({ transferId: i.transferId, itemIndex: i.itemIndex }) : undefined;

  const rows = groupThread(thread.items);
  // The host has no library (macOS, or Android 9 and older), so no media went there.
  const placesOf = (r: FolderRow) =>
    folderPlaces(r.children, library === undefined || isMedia === undefined ? 0 : r.children.filter((c) => isMedia(c.name ?? '')).length);
  const openFolder = folderKey === null ? undefined : rows.find((r): r is FolderRow => r.kind === 'folder' && r.key === folderKey);
  const offline = device != null && device.presence !== undefined && deviceStatus(device) === 'offline';

  // The progress of each transfer on the page. The `transfer.progress` event
  // has no item index, so the percent of a file comes from the bytes of the
  // whole transfer. The engine writes the `done` item rows only at the end, so
  // the item state does not tell which file is done.
  const byTransfer = new Map<string, ThreadItem[]>();
  for (const it of thread.items) {
    const list = byTransfer.get(it.transferId);
    if (list) list.push(it);
    else byTransfer.set(it.transferId, [it]);
  }
  const rowTid = rowTransferId;
  const isRunning = (tid: string): boolean => byTransfer.get(tid)?.[0]?.transferState === 'active';
  // A transfer that ran in this session keeps its fill after it ends, so the
  // fill fades out. A transfer from an earlier session has no fill.
  const tracked = (tid: string): boolean => isRunning(tid) || progress[tid] !== undefined;
  // One pass for each tracked transfer on each render. A row reads this map.
  // `filling` is the file that fills now: the first file, in item order, below 100.
  type Live = { percentOf: PercentOf; filling: string | null; bytes: { done: number; total: number } };
  const live = new Map<string, Live>();
  for (const [tid, items] of byTransfer) {
    if (!tracked(tid)) continue;
    const s = summaries.find((x) => x.transferId === tid);
    const bytes = { done: progress[tid]?.done ?? s?.bytesDone ?? 0, total: progress[tid]?.total ?? s?.bytesTotal ?? 0 };
    const percentOf = percentsOf(items, bytes.done, items[0].transferState === 'done');
    const f = isRunning(tid)
      ? items.filter((i) => i.type === 'file').sort((a, b) => a.itemIndex - b.itemIndex)
        .find((i) => { const p = percentOf(i); return p !== undefined && p < 100; })
      : undefined;
    live.set(tid, { percentOf, filling: f ? itemKey(f) : null, bytes });
  }
  // One Stop for each running send: on the first row that can show it.
  const stopRow = new Map<string, string>();
  for (const r of rows) {
    const tid = rowTid(r);
    if (stopRow.has(tid) || !isRunning(tid)) continue;
    if (canStopRow(r)) stopRow.set(tid, rowKey(r));
  }
  // Consecutive rows of one transfer share one speed hook.
  const runs: { tid: string; rows: { row: Row; idx: number }[] }[] = [];
  rows.forEach((row, idx) => {
    const last = runs[runs.length - 1];
    if (last && last.tid === rowTid(row)) last.rows.push({ row, idx });
    else runs.push({ tid: rowTid(row), rows: [{ row, idx }] });
  });

  const togglePill = (r: PillRow) => {
    Keyboard.dismiss();
    setOpenPills((prev) => {
      const next = new Set(prev);
      if (!next.delete(r.key)) next.add(r.key);
      return next;
    });
  };

  // The engine cut the item list of this send. Say so once, after the last
  // row of the send. A folder sheet says it for its own files.
  const cutNote = (row: Row, idx: number) => {
    const cut = rowIsCut(row);
    const next = rows[idx + 1];
    return cut && (next === undefined || rowTid(next) !== rowTid(row)) ? (
      <Text style={ui.hint}>Some items of this send are not shown.</Text>
    ) : null;
  };

  const renderItem = (it: ThreadItem, speedText: string | null, onStopRunning: (() => void) | undefined) => {
    const tid = it.transferId;
    const lv = live.get(tid);
    const p = lv?.percentOf(it);
    // The meta line shows only while the transfer runs. The speed shows only
    // on the file that fills now, after the warm-up of the speed hook.
    const meta = p === undefined || !isRunning(tid) || bubbleKind(it) !== 'file' ? undefined
      : speedText !== null && lv?.filling === itemKey(it) ? `${p}% · ${speedText}`
      : `${p}%`;
    return (
    <Bubble
      key={itemKey(it)}
      item={it}
      progress={p}
      meta={meta}
      onStopRunning={onStopRunning}
      thumb={it.type === 'file' ? thumb : undefined}
      visible={seen.has(itemKey(it))}
      onLayout={thumb && it.type === 'file' ? rowLayout(itemKey(it)) : undefined}
      onCopy={
        actions?.copy
          ? (t) => {
              actions.copy?.(t);
              toast.show('Copied');
            }
          : undefined
      }
      onCopyWhole={
        actions?.copy
          ? (i) => {
              // The page cut this text. Copy the whole text, or copy nothing.
              void engine.getItemText(i.transferId, i.itemIndex).then(
                (whole) => {
                  actions.copy?.(whole);
                  say('Copied');
                },
                () => say('Could not copy the whole text.'),
              );
            }
          : undefined
      }
      onPreview={preview}
      onShare={share && canShare(it) ? share : undefined}
      onOpenHeld={openHeld}
      onRetry={(i) => void retry(i.transferId)}
      onStop={(i) => void stopWaiting(i.transferId)}
    />
    );
  };

  const renderRow = (row: Row, idx: number, speedText: string | null) => {
    const tid = rowTid(row);
    const lv = live.get(tid);
    const pct = lv?.percentOf;
    const onStopRunning = stopRow.get(tid) === rowKey(row) ? () => setStopFor(tid) : undefined;
    switch (row.kind) {
      case 'folder': {
        // The folder shows the speed while one of its files fills.
        const folderMeta = speedText !== null && row.children.some((c) => itemKey(c) === lv?.filling) ? speedText : undefined;
        return (
          <FolderBubble
            key={rowKey(row)}
            row={row}
            savedLine={savedLine(placesOf(row), library, saveFolder)}
            onOpen={(r) => { Keyboard.dismiss(); setFolderKey(r.key); }}
            percentOf={pct}
            onStopRunning={onStopRunning}
            meta={folderMeta}
          />
        );
      }
      case 'pill': {
        const open = openPills.has(row.key);
        // The pill shows the speed while one of its files fills.
        const pillMeta = speedText !== null && row.items.some((c) => itemKey(c) === lv?.filling) ? speedText : undefined;
        return (
          <React.Fragment key={rowKey(row)}>
            <PillBubble row={row} open={open} onToggle={togglePill} percentOf={pct} onStopRunning={onStopRunning} meta={pillMeta} />
            {open ? row.items.map((it) => renderItem(it, speedText, undefined)) : null}
            {cutNote(row, idx)}
          </React.Fragment>
        );
      }
      case 'item':
        return (
          <React.Fragment key={rowKey(row)}>
            {renderItem(row.item, speedText, onStopRunning)}
            {cutNote(row, idx)}
          </React.Fragment>
        );
      default: {
        const unknown: never = row;
        return unknown;
      }
    }
  };

  // The rows of the Add menu. The sheet and the popover show the same rows.
  // The host capability picks the rows: iOS and macOS give the merged picker
  // (2 rows), Android gives Files and Folder (3 rows).
  const menuRows = (compact: boolean) => (
    <>
      {/* With album access the row opens the album picker. It asks for access first,
          and its button "Pick individual photos" opens the system picker. */}
      {media ? <MenuRow compact={compact} icon="photo" title="Photos or Videos" sub="From your library" onPress={canAlbums ? openAlbums : pickMedia} testID="pick-menu-photos" /> : null}
      {pickFilesOrFolders ? (
        <MenuRow compact={compact} icon="folder" title="Files or Folders" sub="Pick anything" onPress={pickAnything} testID="pick-menu-anything" />
      ) : (
        <>
          {onPickFiles ? <MenuRow compact={compact} icon="file" title="Files" sub="Pick one or more files" onPress={pick} testID="pick-menu-files" /> : null}
          {onPickFolder ? <MenuRow compact={compact} icon="folder" title="Folder" sub="Send a whole folder" onPress={pickFolder} testID="pick-menu-folder" /> : null}
        </>
      )}
    </>
  );

  // react-native-macos key events: the popover View takes Escape. iOS and
  // Android ignore these two props. They are not in the react-native types.
  const escapeKeys = {
    keyDownEvents: [{ key: 'Escape' }],
    onKeyDown: (e: { nativeEvent: { key: string } }) => { if (e.nativeEvent.key === 'Escape') setMenuOpen(false); },
  } as object;

  return (
    <View style={ui.screen} ref={rootRef} onLayout={addMenu === 'popover' && menuOpen ? placePopover : undefined}>
      {header}
      <ScrollView
        ref={scroller}
        contentContainerStyle={ui.threadList}
        onScroll={onScroll}
        onLayout={(e) => { metrics.current.view = e.nativeEvent.layout.height; checkSeen(); }}
        scrollEventThrottle={64}
        onContentSizeChange={onContentSize}
        keyboardShouldPersistTaps="handled"
      >
        {loadError !== '' ? (
          <View style={ui.stackSm}>
            <Note tone="err" title="The conversation did not load" body={loadError} testID="thread-error" />
            <Btn label="Try again" variant="quiet" onPress={() => void load()} testID="thread-reload" />
          </View>
        ) : null}
        {thread.olderCursor !== null ? (
          <Btn label="Show earlier" variant="ghost" disabled={paging} onPress={() => void loadOlder()} testID="thread-load-older" />
        ) : null}
        {device !== undefined && thread.items.length === 0 && loadError === '' ? (
          <Empty title="Nothing here yet" body="Send the first file or note with the buttons below. It travels straight to this device over your Wi-Fi." />
        ) : null}
        {runs.map((run) => {
          const b = live.get(run.tid)?.bytes;
          if (!b) return run.rows.map(({ row, idx }) => renderRow(row, idx, null));
          return (
            <TransferProgress
              key={`run:${rowKey(run.rows[0].row)}`}
              transferId={run.tid}
              done={b.done}
              total={b.total}
              running={isRunning(run.tid)}
            >
              {(speedText) => run.rows.map(({ row, idx }) => renderRow(row, idx, speedText))}
            </TransferProgress>
          );
        })}
        {batchSt === null ? null : batchSt.paused ? (
          <View style={ui.stackSm}>
            <Note
              tone="warn"
              title={`Batch ${batchSt.batch} did not send`}
              body={batchBody(batchSt)}
              testID="batch-row"
              accessibilityLabel={`Batch ${batchSt.batch} did not send. ${batchBody(batchSt)}`}
            />
            <View style={ui.row}>
              <Btn label="Retry" variant="quiet" disabled={batchBusy} onPress={() => void batchCall(batch?.retry)} testID="batch-retry" />
              <Btn label="Stop" variant="danger" disabled={batchBusy} onPress={() => void batchCall(batch?.stop)} testID="batch-stop" />
            </View>
          </View>
        ) : (
          <View
            style={[ui.card, { marginBottom: 8 }]}
            testID="batch-row"
            accessibilityLabel={batchSt.remaining > 0 ? `${batchSt.remaining} more waiting - batch ${batchSt.batch} of ${batchSt.of}` : `Sending batch ${batchSt.batch} of ${batchSt.of}`}
          >
            <Text style={ui.h3}>
              {batchSt.remaining > 0 ? `${batchSt.remaining} more waiting - batch ${batchSt.batch} of ${batchSt.of}` : `Sending batch ${batchSt.batch} of ${batchSt.of}`}
            </Text>
            {batchPct === null ? null : (
              <View
                style={ui.barTrack}
                testID="batch-bar"
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: batchPct }}
              >
                <View style={[ui.barFill, { width: `${batchPct}%` }]} />
              </View>
            )}
            {batchSt.skipped ? (
              <Text style={ui.hint} testID="batch-skipped">
                {`${batchSt.skipped} ${batchSt.skipped === 1 ? 'item' : 'items'} could not be read and did not send.`}
              </Text>
            ) : null}
            <Text style={ui.hint} numberOfLines={1} testID="batch-speed">
              {batchSpeed
                ?? (batchSt.transferId === undefined
                  ? 'Daak prepares the next batch.'
                  : device && presenceOf(device).rank >= 2
                    ? `Daak waits for ${name}.`
                    : 'No speed yet.')}
            </Text>
            <View style={ui.row}>
              <Btn label="Stop" variant="danger" disabled={batchBusy} onPress={() => void batchCall(batch?.stop)} testID="batch-stop-running" />
            </View>
          </View>
        )}
      </ScrollView>

      {active.map((s) => (
        <ActiveSendCard
          key={s.transferId}
          s={s}
          live={progress[s.transferId]}
          name={name}
          onStop={() => setStopFor(s.transferId)}
          stop={!stopRow.has(s.transferId)}
        />
      ))}

      {result ? (
        <View style={{ paddingHorizontal: 12, gap: 8 }}>
          <Note tone="err" title={result.title} body={result.body} testID="thread-result" />
          {result.retry ? <Btn label="Try again" variant="quiet" onPress={() => void submit()} testID="thread-retry-send" /> : null}
        </View>
      ) : null}
      {offline && result === null ? (
        <View style={{ paddingHorizontal: 12 }}>
          {/* Design #cd-offline-note. The peer is Offline, not Away. */}
          <Note
            icon={<WifiOffIcon />}
            body={`${name} is not on this Wi-Fi. What you send waits here and goes when they are back.`}
          />
        </View>
      ) : null}

      <ComposerWrap avoid={keyboardAvoiding}>
      <View style={ui.composer}>
        {files.length > 0 || mediaRefs.length > 0 || stagedAlbum !== null || preparing ? (
          <View style={ui.stackSm}>
            <View style={[ui.row, { flexWrap: 'wrap' }]}>
              {folded ? (
                <>
                  {/* Design thread-previews.html: one pill with an expand arrow. A tap lists the items. */}
                  <Pressable
                    onPress={() => { Keyboard.dismiss(); setReview(LOOSE); }}
                    accessibilityRole="button"
                    accessibilityLabel={`Review ${plural(loose.items.length, 'file', 'files')}`}
                    testID="files-review"
                    style={({ pressed }) => [ui.chip, { flexGrow: 1, gap: 8 }, pressed ? ui.pressed : null]}
                  >
                    <Text style={ui.chipLabel} testID="files-review-label">{plural(loose.items.length, 'file', 'files')}</Text>
                    {/* `.pill .chev`: 13 px, muted, pushed to the right. */}
                    <Text style={{ fontSize: 13, marginLeft: 'auto', color: colors.muted }} testID="files-review-arrow">▾</Text>
                  </Pressable>
                  {files.filter((p) => folders[p]).map((p) => removeChip(p))}
                </>
              ) : (
                files.map((p) => removeChip(p))
              )}
              {folded ? null : mediaRefs.map((r, i) => (
                <View key={r.token} style={ui.chip} testID={`chip-media-${r.token}`}>
                  <ChipThumb item={loose.items[files.filter((f) => !folders[f]).length + i]} thumb={thumb} />
                  <Text style={ui.chipLabel} numberOfLines={1}>{r.name}</Text>
                  <Pressable
                    onPress={() => removeMedia(r)}
                    disabled={sending}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${r.name}`}
                    testID={`remove-media-${r.token}`}
                    hitSlop={8}
                  >
                    <Text style={ui.chipLabelOn}>×</Text>
                  </Pressable>
                </View>
              ))}
              {stagedAlbum ? albumChip(stagedAlbum) : null}
              {preparing ? (
                <View style={ui.chip} testID="prepare-chip">
                  <Text style={ui.chipLabel}>Preparing…</Text>
                </View>
              ) : null}
              {preparing ? <Btn label="Cancel" variant="ghost" size="sm" onPress={cancelPrepare} testID="prepare-cancel" /> : null}
            </View>
          </View>
        ) : null}
        {pickError !== null ? <Note tone="warn" body={pickError} testID="pick-error" accessibilityLabel={pickError} /> : null}
        <View style={ui.composerRow} testID="composer-row">
          {(onPickFiles && onPickFolder) || (pickFilesOrFolders && media) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add files or folders"
              ref={anchorRef}
              onPress={openMenu}
              disabled={sending}
              testID="pick-files"
              style={({ pressed }) => [ui.btn, ui.btnQuiet, ui.addIcon, pressed ? ui.pressed : null]}
            >
              <PaperclipIcon />
            </Pressable>
          ) : pickFilesOrFolders || onPickFiles ? (
            <Btn label={pickLabel} variant="quiet" disabled={sending} onPress={pickFilesOrFolders ? pickAnything : pick} testID="pick-files" />
          ) : null}
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder="Or type a note"
            placeholderTextColor={colors.meta}
            accessibilityLabel="Type a note"
            multiline
            style={[ui.input, ui.fill, { maxHeight: 120, minHeight: control.minHeight, textAlignVertical: 'top' }]}
          />
          <Btn label="Send" variant="primary" disabled={!canSend} onPress={() => void submit()} testID="send" />
        </View>
      </View>
      </ComposerWrap>

      {addMenu === 'sheet' ? (
        <Sheet open={menuOpen} variant="plain" title="Add" onClose={() => setMenuOpen(false)}>
          {/* `.rowbtn + .rowbtn { margin-top: 2px }`. */}
          <View style={{ gap: 2 }} testID="pick-menu-rows">{menuRows(false)}</View>
        </Sheet>
      ) : null}

      {/* Design add-sheet.html "5 · Mac menu" (`.pop`): a panel next to the add
          button. A click outside or Escape closes it. Not a Modal: see Sheet.tsx. */}
      {addMenu === 'popover' && menuOpen ? (
        <>
          <Pressable
            testID="add-popover-outside"
            accessibilityRole="button"
            accessibilityLabel="Close menu"
            style={StyleSheet.absoluteFill}
            onPress={() => setMenuOpen(false)}
          />
          <View
            ref={popRef}
            testID="add-popover"
            accessibilityRole="menu"
            focusable
            // The popover takes focus for Escape. The system ring must not draw round it.
            {...({ enableFocusRing: false } as object)}
            style={[pop.box, { left: popAt.left, bottom: popAt.bottom }]}
            onLayout={(e) => {
              const h = e.nativeEvent.layout.height;
              if (h > 0 && h !== popH.current) {
                popH.current = h;
                placePopover();
              }
            }}
            {...escapeKeys}
          >
            {menuRows(true)}
            {/* `.pop::before`: the 10 pt arrow. It points down to the add button. */}
            <View pointerEvents="none" style={[pop.arrow, { left: popAt.arrow }]} />
          </View>
        </>
      ) : null}

      {/* Design add-sheet.html "4 · Folder review": a head, the tree, and a Remove and Send foot. */}
      <Sheet open={reviewShown} variant="plain" onClose={() => setReview(null)}>
        <View style={rv.head} testID="review-head">
          <View style={ui.iconTile} testID="review-tile">
            {review === LOOSE || review === ALBUM ? <FileIcon testID="review-icon-file" /> : <FolderIcon testID="review-icon-folder" />}
          </View>
          <View style={ui.fill}>
            <Text style={rv.title} accessibilityRole="header" numberOfLines={1} ellipsizeMode="middle">{reviewTitle}</Text>
            {reviewSub !== '' ? <Text style={rv.sub} numberOfLines={1} testID="review-sub">{reviewSub}</Text> : null}
          </View>
        </View>
        {review === LOOSE ? (
          // The loose files and photos list as a folder lists its files: a virtual list with
          // the preview, the name, the size, and a Remove button for each row.
          <View style={rv.tree}>
            <FileTree items={loose.items} maxHeight={heights.loose} thumb={thumb} trail={removeLoose} />
          </View>
        ) : review === ALBUM ? (
          <View style={rv.tree}>
            <FileTree items={albumItems} maxHeight={heights.loose} thumb={thumb} />
          </View>
        ) : reviewDir !== undefined && dirItems !== null ? (
          <View style={rv.tree}>
            {reviewDir.list !== undefined && reviewDir.list.length < reviewDir.files ? (
              <Text style={ui.rowSub} numberOfLines={1}>{`Showing the first ${reviewDir.list.length} of ${reviewDir.files} files`}</Text>
            ) : null}
            <FileTree items={dirItems} maxHeight={heights.tree} thumb={thumb} />
          </View>
        ) : null}
        {/* `.rv-foot`: two equal buttons. */}
        <View style={rv.foot} testID="review-foot">
          {review === LOOSE ? (
            <Btn
              label="Remove"
              accessibilityLabel={`Remove ${reviewTitle}`}
              variant="quiet"
              style={rv.quiet}
              labelStyle={rv.label}
              disabled={sending && mediaRefs.length > 0}
              testID="files-review-remove"
              onPress={removeAllLoose}
            />
          ) : review === ALBUM ? (
            <Btn
              label="Remove"
              accessibilityLabel={`Remove ${reviewTitle}`}
              variant="quiet"
              style={rv.quiet}
              labelStyle={rv.label}
              disabled={sending}
              testID="files-review-remove"
              onPress={removeAlbum}
            />
          ) : (
            <Btn
              label="Remove"
              accessibilityLabel={`Remove ${reviewTitle}`}
              variant="quiet"
              style={rv.quiet}
              labelStyle={rv.label}
              testID={`review-remove-${reviewTitle}`}
              onPress={() => { if (review !== null) remove(review); }}
            />
          )}
          {/* The composer Send: the same path and the same disabled state. */}
          <Btn
            label={reviewAll ? 'Send' : 'Send all'}
            variant="primary"
            style={rv.send}
            labelStyle={rv.label}
            disabled={!canSend}
            testID="files-review-send"
            onPress={() => { setReview(null); void submit(); }}
          />
        </View>
      </Sheet>

      {openFolder !== undefined ? (
        <FolderSheet
          row={openFolder}
          open
          onClose={() => setFolderKey(null)}
          onRetry={(i) => void retry(i.transferId)}
          onStop={(r) => {
            // One sheet shows at a time. The confirm sheet replaces the folder sheet.
            setFolderKey(null);
            setStopFor(r.transferId);
          }}
          onPreview={preview}
          onShare={share}
          canShare={canShare}
          onOpenHeld={openHeld}
          places={placesOf(openFolder)}
          percentOf={live.get(openFolder.transferId)?.percentOf}
          library={library}
          saveFolder={saveFolder}
          thumb={thumb}
        />
      ) : null}

      <Sheet
        open={stopFor !== null}
        title="Stop sending?"
        onClose={() => setStopFor(null)}
        actions={
          <>
            <Btn label="Stop sending" variant="danger" block onPress={() => void stop()} testID="confirm-stop" />
            <Btn label="Keep sending" variant="ghost" block onPress={() => setStopFor(null)} testID="keep-sending" />
          </>
        }
      >
        <Text style={ui.lead}>
          {`Nothing has reached ${name} yet. If you stop now, the items stay on this ${deviceNoun}.`}
        </Text>
      </Sheet>

      {albumsOpen && canAlbums && albums ? (
        // Not a Modal: see Sheet.tsx. The picker covers the thread.
        <View style={StyleSheet.absoluteFill}>
          <AlbumPicker
            host={albums}
            onClose={() => setAlbumsOpen(false)}
            // The screen stays under the system picker. A cancel returns to it.
            onPickIndividual={() => { void pickMedia().then((leave) => { if (leave && alive.current) setAlbumsOpen(false); }); }}
            onAdd={stageAlbum}
          />
        </View>
      ) : null}
    </View>
  );
}

// The design `#cd-add` icon: a paperclip. react-native-svg is not a
// dependency, so it is a long loop with a short open loop inside, turned
// 45 degrees. The stroke is the design 1.75 at 20 points.
const CLIP_STROKE = 1.75;

const MENU_ICONS = { photo: PhotoIcon, file: FileIcon, folder: FolderIcon };
/** The design `--focus-ring`. */
const FOCUS_RING = '0 0 0 2px rgba(59, 130, 246, 0.6)';

/**
 * One row of the Add menu: an icon tile, a title, and a line below it. The
 * sheet row (design add-sheet.html `.rowbtn`) has a chevron. The `compact`
 * popover row (`.mrow`) is smaller and has no chevron.
 */
function MenuRow({ icon, title, sub, onPress, testID, compact = false }: {
  icon: keyof typeof MENU_ICONS;
  title: string;
  sub: string;
  onPress: () => void;
  testID: string;
  compact?: boolean;
}) {
  const Icon = MENU_ICONS[icon];
  // Only a pointer and a keyboard (macOS) send these events. A phone never does.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole={compact ? 'menuitem' : 'button'}
      accessibilityLabel={title}
      accessibilityHint={sub}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      // The design ring below replaces the system focus ring (react-native-macos prop).
      {...({ enableFocusRing: false } as object)}
      testID={testID}
      // `.rowbtn`: 8 padding on each side. `.mrow`: 6 by 8, 48 high, radius 6.
      // `:hover` is a 0.04 wash, not a fade. `:focus-visible` is `--focus-ring`.
      style={({ pressed }) => [
        ui.row,
        compact ? pop.row : { minHeight: 64, padding: 8, borderRadius: radius.md },
        pressed || hovered ? { backgroundColor: colors.hover } : null,
        focused ? { boxShadow: FOCUS_RING } : null,
      ]}
    >
      <View style={[ui.iconTile, compact ? pop.tile : null]} testID={`${testID}-tile`}>
        <Icon size={compact ? 18 : undefined} testID={`menu-icon-${icon}`} />
      </View>
      {/* `.row-main` is a grid with no gap. */}
      <View style={[ui.rowMain, { gap: 0 }]} testID={`${testID}-main`}>
        <Text style={[ui.rowTitle, compact ? pop.title : null]}>{title}</Text>
        <Text style={[ui.rowSub, compact ? pop.sub : null]}>{sub}</Text>
      </View>
      {compact ? null : <ChevronRightIcon testID="menu-chevron" />}
    </Pressable>
  );
}

// Design add-sheet.html "5 · Mac menu": `.pop`, `.pop::before`, `.mrow`, and `.mrow .ico-tile`.
const pop = StyleSheet.create({
  box: {
    position: 'absolute',
    width: 244,
    padding: 6,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    // `box-shadow: 0 12px 32px rgba(0,0,0,.28)`.
    shadowColor: '#000',
    shadowOpacity: 0.28,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 12 },
    elevation: 8,
  },
  arrow: {
    position: 'absolute',
    bottom: -6,
    width: 10,
    height: 10,
    backgroundColor: colors.bg,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.border,
    transform: [{ rotate: '45deg' }],
  },
  row: { minHeight: 48, paddingVertical: 6, paddingHorizontal: 8, borderRadius: radius.sm, gap: 12 },
  tile: { width: 32, height: 32, borderRadius: radius.sm },
  // `.mrow .row-t` 14 px (line height 1.3) and `.mrow .row-s` 12 px (line height 1.35).
  title: { fontSize: 14, lineHeight: 18.2 },
  sub: { fontSize: 12, lineHeight: 16.2 },
});

// Design add-sheet.html "4 · Folder review": `.rv-head`, `.rv-t`, `.rv-s`, `.tree`, and `.rv-foot`.
const rv = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 8, paddingBottom: 12 },
  title: { fontSize: 18, fontWeight: '600', lineHeight: 22.5, color: colors.fg },
  sub: { fontSize: 14, lineHeight: 21, color: colors.muted },
  tree: { borderTopWidth: 1, borderTopColor: colors.border, marginHorizontal: -8, paddingHorizontal: 8, paddingBottom: 8 },
  foot: { flexDirection: 'row', gap: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.border },
  // `.btn`: min height 48, label 16. `.btn-primary`: `--btn-inset`. `.btn-quiet`: border `--meta`.
  send: {
    flex: 1,
    minHeight: 48,
    boxShadow: 'inset 0 0.5px 0 rgba(255, 255, 255, 0.2), inset 0 0 0 0.5px rgba(0, 0, 0, 0.2), 0 1px 2px rgba(0, 0, 0, 0.05)',
  },
  quiet: { flex: 1, minHeight: 48, borderWidth: 1, borderColor: colors.meta },
  label: { fontSize: 16 },
});

/**
 * The place of the Add popover in the screen root. It sits 6 above the add
 * button, at the button left edge, and stays 8 inside the root: left + 244 is
 * at most the root width - 8, and the top is at least 8. The arrow points at
 * the button centre. All values are in window points.
 */
export function popoverPlace(
  anchor: { x: number; y: number; width: number; height: number },
  root: { x: number; y: number; width: number; height: number },
  popHeight: number,
): { left: number; bottom: number; arrow: number } {
  const W = 244;
  const M = 8;
  const left = Math.max(M, Math.min(anchor.x - root.x, root.width - M - W));
  const bottom = Math.min(root.height - (anchor.y - root.y) + 6, root.height - popHeight - M);
  const arrow = Math.max(8, Math.min(W - 18, anchor.x - root.x + anchor.width / 2 - left - 5));
  return { left, bottom, arrow };
}

/** The paperclip of the add button on a phone. */
function PaperclipIcon({ color = colors.fg }: { color?: string }) {
  return (
    <View testID="paperclip-icon" style={{ width: 20, height: 20, alignItems: 'center', justifyContent: 'center', transform: [{ rotate: '45deg' }] }}>
      <View
        style={{
          width: 8,
          height: 19,
          borderWidth: CLIP_STROKE,
          borderColor: color,
          borderRadius: 4,
          alignItems: 'center',
          paddingTop: 4,
        }}
      >
        <View
          style={{
            width: 3.5,
            height: 9,
            borderWidth: CLIP_STROKE,
            borderTopWidth: 0,
            borderColor: color,
            borderBottomLeftRadius: 2,
            borderBottomRightRadius: 2,
          }}
        />
      </View>
    </View>
  );
}

// The design `#cd-offline-note` icon: a wifi-off mark. react-native-svg is not
// a dependency, so three arcs, a dot, and a slash are View elements at the
// design geometry (viewBox 24). A number below is a design unit times K.
const WIFI_ICON = 20;
const WIFI_K = WIFI_ICON / 24;
const WIFI_STROKE = 1.75 * WIFI_K;
const WIFI_OX = 12 * WIFI_K; // The arcs spray from this point.
const WIFI_OY = 20 * WIFI_K;
const WIFI_RADII = [15, 10, 5]; // The three arc radii of the design.
const WIFI_SLASH = 20 * Math.SQRT2 * WIFI_K; // The slash runs 2,2 to 22,22.

/** One wifi arc. A quarter ring, turned to sit symmetric about the vertical. */
function WifiArc({ r, color }: { r: number; color: string }) {
  const d = r * WIFI_K;
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: WIFI_OX,
        top: WIFI_OY - d,
        width: d,
        height: d,
        borderTopWidth: WIFI_STROKE,
        borderRightWidth: WIFI_STROKE,
        borderTopColor: color,
        borderRightColor: color,
        borderTopRightRadius: d,
        transformOrigin: 'bottom left',
        transform: [{ rotate: '-45deg' }],
      }}
    />
  );
}

/**
 * The offline note icon of the design: a wifi mark with a slash. The stroke
 * uses the muted tone. The icon replaces the note dot.
 */
function WifiOffIcon({ color = colors.muted }: { color?: string }) {
  return (
    <View style={{ width: WIFI_ICON, height: WIFI_ICON }} testID="wifi-off-icon">
      {WIFI_RADII.map((r) => (
        <WifiArc key={r} r={r} color={color} />
      ))}
      <View
        style={{
          position: 'absolute',
          left: WIFI_OX - WIFI_STROKE / 2,
          top: WIFI_OY - WIFI_STROKE / 2,
          width: WIFI_STROKE,
          height: WIFI_STROKE,
          borderRadius: WIFI_STROKE / 2,
          backgroundColor: color,
        }}
      />
      <View
        style={{
          position: 'absolute',
          left: 12 * WIFI_K - WIFI_SLASH / 2,
          top: 12 * WIFI_K - WIFI_STROKE / 2,
          width: WIFI_SLASH,
          height: WIFI_STROKE,
          borderRadius: WIFI_STROKE / 2,
          backgroundColor: color,
          transform: [{ rotate: '45deg' }],
        }}
      />
    </View>
  );
}

