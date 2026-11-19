import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, FlatList, Image, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { Btn, Note } from '../components/ds';
import { LockIcon, PhotoIcon } from '../components/icons';
import { colors, radius, spacing, ui } from '../theme';
import { humanBytes } from './quarantine-facts';
import type { MediaRef } from './ThreadScreen';

export type AlbumAccess = 'full' | 'limited' | 'denied' | 'unavailable';
export type Album = { id: string; name: string; count: number; bytes: number; coverUri?: string };

/**
 * The album verbs of the host (design add-sheet.html, screens 2 and 3). The
 * Photos or Videos row of the Add sheet opens this picker only when the host
 * gives this object.
 */
export type AlbumHost = {
  /** The access now. It does not ask the user. */
  access: () => Promise<AlbumAccess>;
  /** Ask the user once. Resolves the new access. */
  request: () => Promise<'full' | 'limited' | 'denied'>;
  list: () => Promise<Album[]>;
  /** The items of one album, the same shape as a pick. */
  refs: (albumId: string, opts?: { skipICloud?: boolean }) => Promise<MediaRef[]>;
  /** Opens the system settings of the app. Without it the denied state has the fallback link only. */
  openSettings?: () => void;
};

/** The grid draws at most this count of cards at first, and adds at most this count in one step. */
export const ALBUM_WINDOW = 12;
const COLUMNS = 2;

const FALLBACK = 'Choose individual photos instead';

/**
 * The most items of one album send: 8 items in each batch
 * (`MAX_STAGED_COPIES` in @daak/platform) times 1000 batches (`MAX_BATCHES`).
 * A larger album makes the plan fail with PLAN_TOO_LARGE.
 */
export const ALBUM_MAX_ITEMS = 8 * 1000;

const tooMany = (a: Album) => a.count > ALBUM_MAX_ITEMS;
const TOO_MANY = `This album has more than ${ALBUM_MAX_ITEMS} items. Open the album and pick fewer.`;

function sendLabel(a: Album): string {
  if (a.count === 0) return 'This album is empty';
  if (tooMany(a)) return 'This album is too large';
  const size = humanBytes(a.bytes);
  return `Send album "${a.name}" · ${a.count} ${a.count === 1 ? 'item' : 'items'}${size !== '' ? ` · ${size}` : ''}`;
}

/**
 * A picker for a whole album. "All photos" and the two links open the system
 * picker (`onPickIndividual`), so a user who denies access can still send.
 * The picker reads the access again when the app comes back to the foreground
 * and before each action. A loss of access ends a staging that runs.
 */
export function AlbumPicker({ host, onClose, onPickIndividual, onSend, onCancelStaging }: {
  host: AlbumHost;
  onClose: () => void;
  onPickIndividual: () => void;
  /** Starts the send of the refs. The picker closes when it resolves. */
  onSend: (refs: MediaRef[]) => Promise<void>;
  /**
   * Stops a send that `onSend` started and that has not resolved. The picker
   * calls it only after it called `onSend`. It reads the newest value, so an
   * inline function is safe.
   */
  onCancelStaging?: () => void;
}) {
  const [access, setAccess] = useState<AlbumAccess | null>(null);
  // True after a request that the user refused, or after a loss of access.
  const [asked, setAsked] = useState(false);
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [selected, setSelected] = useState<Album | null>(null);
  const [selRefs, setSelRefs] = useState<MediaRef[] | null>(null);
  const [skipICloud, setSkipICloud] = useState(false);
  const [staging, setStaging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  // A new staging or the end of one makes the result of an older one stale.
  const stageSeq = useRef(0);
  const stagingRef = useRef(false);
  const accessRef = useRef<AlbumAccess | null>(null);
  const selId = useRef<string | null>(null);
  // True after `onSend` started the album plan of the current staging. Before
  // that, no album plan runs, and a stop of the peer stops another plan.
  const startedRef = useRef(false);
  // The newest cancel of the parent. A ref, so a parent that passes a new
  // function on each render does not re-run the access effect below.
  const cancelRef = useRef(onCancelStaging);
  cancelRef.current = onCancelStaging;

  const endStaging = useCallback(() => {
    if (!stagingRef.current) return;
    stagingRef.current = false;
    stageSeq.current += 1;
    setStaging(false);
    if (startedRef.current) {
      startedRef.current = false;
      cancelRef.current?.();
    }
  }, []);

  const apply = useCallback((a: AlbumAccess) => {
    const before = accessRef.current;
    accessRef.current = a;
    setAccess(a);
    if (a === 'full' || a === 'limited') {
      host.list().then(
        (l) => { if (alive.current) setAlbums(l); },
        () => { if (alive.current) setAlbums([]); },
      );
      return;
    }
    endStaging();
    selId.current = null;
    setSelected(null);
    setSelRefs(null);
    if (before === 'full' || before === 'limited') setAsked(true);
  }, [host, endStaging]);

  // True when access allows an action. A loss of access shows the denied state.
  // A failed read is not an answer: the picker keeps the last state, and a
  // staging goes on. Only the first read, with no state known, shows the
  // denied state, so the screen does not stay on "Reading your albums".
  const check = useCallback(async (): Promise<boolean> => {
    let a: AlbumAccess;
    try {
      a = await host.access();
    } catch {
      if (!alive.current) return false;
      const last = accessRef.current;
      if (last !== null) return last === 'full' || last === 'limited';
      a = 'denied';
    }
    if (!alive.current) return false;
    if (a !== accessRef.current) apply(a);
    return a === 'full' || a === 'limited';
  }, [host, apply]);

  useEffect(() => {
    void check();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void check();
    });
    return () => sub.remove();
  }, [check]);

  const allow = async () => {
    let a: AlbumAccess;
    try {
      a = await host.request();
    } catch {
      a = 'denied';
    }
    if (!alive.current) return;
    if (a === 'denied') setAsked(true);
    apply(a);
  };

  const select = async (album: Album) => {
    if (staging || !(await check())) return;
    selId.current = album.id;
    setSelected(album);
    setSelRefs(null);
    setError(null);
    if (album.count === 0 || tooMany(album)) return;
    // The refs show the items that wait for iCloud. A later tap makes this result stale.
    host.refs(album.id).then(
      (r) => { if (alive.current && selId.current === album.id) setSelRefs(r); },
      () => {},
    );
  };

  const send = async () => {
    const album = selected;
    if (album === null || album.count === 0 || tooMany(album) || staging) return;
    if (!(await check())) return;
    const mine = ++stageSeq.current;
    stagingRef.current = true;
    startedRef.current = false;
    setStaging(true);
    setError(null);
    const current = () => alive.current && mine === stageSeq.current;
    try {
      const refs = await host.refs(album.id, { skipICloud });
      if (!current()) return;
      if (refs.length === 0) {
        setError('This album has nothing to send.');
        return;
      }
      if (refs.length > ALBUM_MAX_ITEMS) {
        setError(TOO_MANY);
        return;
      }
      startedRef.current = true;
      await onSend(refs);
      if (current()) onClose();
    } catch {
      if (current()) setError('Daak could not read this album.');
    } finally {
      if (mine === stageSeq.current) {
        stagingRef.current = false;
        startedRef.current = false;
        if (alive.current) setStaging(false);
      }
    }
  };

  // The Android back button closes the picker. The access step has no header bar.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose]);

  const fallback = (
    <Btn label={FALLBACK} variant="ghost" block onPress={onPickIndividual} testID="album-fallback" />
  );

  const granted = access === 'full' || access === 'limited';
  const cloudCount = selRefs?.filter((r) => r.iCloud === true).length ?? 0;

  return (
    <View style={[ui.screen, { backgroundColor: colors.bg }]} testID="album-picker">
      {/* Design add-sheet.html screen 2 has no header bar. Cancel, the fallback
          link, and the Android back button leave the access step. */}
      {access !== null && !granted ? null : (
        <View style={[ui.row, { padding: spacing.sm }]}>
          <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={ui.iconbtn} testID="album-close">
            <Text style={ui.appbarGlyph}>×</Text>
          </Pressable>
          <Text style={[ui.h3, ui.fill, { textAlign: 'center' }]} accessibilityRole="header">Photos or Videos</Text>
          <View style={ui.iconbtn} />
        </View>
      )}

      {access === null ? (
        <View style={[ui.pad, ui.fill]}><Text style={ui.muted}>Reading your albums</Text></View>
      ) : !granted ? (
        // Design `.perm`: the text block in the middle, the buttons at the bottom.
        <View style={perm.screen} testID="album-access">
          {/* Not in the design. iOS has no back button, so this is the direct way out.
              It is absolute, so the centred block does not move. */}
          <Pressable accessibilityRole="button" accessibilityLabel="Cancel" onPress={onClose} style={perm.cancel} testID="album-cancel">
            <Text style={perm.cancelText}>Cancel</Text>
          </Pressable>
          <View style={perm.mid} testID="album-access-mid">
            <View
              testID="album-access-icon"
              style={[ui.iconTile, { width: 80, height: 80, borderRadius: radius.lg }]}
            >
              <PhotoIcon size={36} />
            </View>
            <Text style={perm.h2} accessibilityRole="header">Daak needs access to your photos</Text>
            <Text style={perm.p}>
              {access === 'unavailable'
                ? 'This device cannot show albums to Daak.'
                : 'Access lets you send a whole album in one tap. Daak does not upload anything. Photos go only to your paired device.'}
            </Text>
            <View style={perm.lock}>
              <LockIcon size={14} testID="album-lock" />
              <Text style={perm.lockText}>End to end encrypted</Text>
            </View>
          </View>
          <View style={ui.stackSm}>
            {/* The iCloud fact of the privacy text. It is not in the design, so it sits small above the buttons. */}
            {access !== 'unavailable' ? (
              <Text style={[perm.lockText, { textAlign: 'center' }]} testID="album-access-icloud">
                An item that is only in iCloud downloads over the internet first.
              </Text>
            ) : null}
            {access === 'denied' && !asked ? (
              <Btn label="Allow access" variant="primary" block onPress={() => void allow()} testID="album-allow" />
            ) : null}
            {access === 'denied' && asked && host.openSettings ? (
              <Btn label="Open Settings" variant="primary" block onPress={host.openSettings} testID="album-settings" />
            ) : null}
            {/* `.linkbtn`: a 14 px underlined text link. */}
            <Pressable accessibilityRole="link" onPress={onPickIndividual} style={perm.link} testID="album-fallback">
              <Text style={perm.linkText}>{FALLBACK}</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <>
          <View style={[ui.row, { borderBottomWidth: 1, borderColor: colors.border }]} accessibilityRole="tablist">
            <Pressable accessibilityRole="tab" accessibilityState={{ selected: true }} style={[ui.fill, tabStyle(true)]} testID="album-tab-albums">
              <Text style={ui.rowTitle}>Albums</Text>
            </Pressable>
            <Pressable accessibilityRole="tab" accessibilityState={{ selected: false }} onPress={onPickIndividual} style={[ui.fill, tabStyle(false)]} testID="album-tab-all">
              <Text style={ui.muted}>All photos</Text>
            </Pressable>
          </View>
          {access === 'limited' ? (
            <Pressable accessibilityRole="button" onPress={host.openSettings} disabled={!host.openSettings} testID="album-limited-banner" style={{ padding: spacing.md }}>
              <Note body="Daak can see only the photos you allowed. Change in Settings." />
            </Pressable>
          ) : null}
          <FlatList
            style={ui.fill}
            data={albums ?? []}
            keyExtractor={(a) => a.id}
            numColumns={COLUMNS}
            // FlatList counts rows when it has columns.
            initialNumToRender={ALBUM_WINDOW / COLUMNS}
            maxToRenderPerBatch={ALBUM_WINDOW / COLUMNS}
            windowSize={3}
            contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}
            columnWrapperStyle={{ gap: spacing.md }}
            ListEmptyComponent={albums === null ? null : <Text style={ui.muted}>No albums to show.</Text>}
            renderItem={({ item }) => (
              <AlbumCard album={item} selected={selected?.id === item.id} onPress={() => void select(item)} />
            )}
          />
          <View style={[ui.stackSm, { padding: spacing.lg, borderTopWidth: 1, borderColor: colors.border }]}>
            {cloudCount > 0 ? (
              <>
                {/* A count from the refs, not a live download state. */}
                <View testID="album-icloud">
                  <Text style={ui.rowTitle}>{`${cloudCount} ${cloudCount === 1 ? 'item is' : 'items are'} only in iCloud.`}</Text>
                  <Text style={ui.hint}>Daak downloads them from iCloud first. This download uses the internet, not only your local network.</Text>
                </View>
                <View style={ui.row}>
                  <Text style={[ui.rowTitle, ui.fill]}>Skip iCloud-only items</Text>
                  <Switch value={skipICloud} onValueChange={setSkipICloud} accessibilityLabel="Skip iCloud-only items" testID="album-skip-icloud" />
                </View>
              </>
            ) : null}
            <Text style={ui.hint}>Photos can hold their location. Daak sends the file as it is.</Text>
            {selected !== null && tooMany(selected) ? <Text style={ui.errTxt}>{TOO_MANY}</Text> : null}
            {error !== null ? <Text style={ui.errTxt}>{error}</Text> : null}
            <Btn
              label={selected === null ? 'Choose an album' : sendLabel(selected)}
              variant="primary"
              block
              disabled={selected === null || selected.count === 0 || tooMany(selected) || staging}
              onPress={() => void send()}
              testID="album-send"
            />
            <Btn label="Open album to pick some" variant="ghost" block onPress={onPickIndividual} testID="album-open" />
            {fallback}
          </View>
        </>
      )}
    </View>
  );
}

// Design add-sheet.html `.perm`, `.perm-mid`, `.perm h2`, `.perm p`, `.perm-lock`, and `.linkbtn`.
// The app root is inside a SafeAreaView, so the paddings are the parts above the safe areas.
const perm = StyleSheet.create({
  screen: { flex: 1, paddingTop: 24, paddingHorizontal: 24, paddingBottom: 16 },
  mid: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16 },
  h2: { fontSize: 24, fontWeight: '600', letterSpacing: -0.48, lineHeight: 28.8, maxWidth: 300, textAlign: 'center', color: colors.fg },
  p: { fontSize: 16, lineHeight: 24, color: colors.fg2, maxWidth: 310, textAlign: 'center' },
  lock: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  lockText: { fontSize: 12, color: colors.muted },
  link: { minHeight: 44, padding: 8, marginTop: 2, alignSelf: 'center', justifyContent: 'center' },
  linkText: { fontSize: 14, color: colors.fg, textDecorationLine: 'underline' },
  cancel: { position: 'absolute', top: 0, left: 8, minHeight: 44, paddingHorizontal: 8, justifyContent: 'center', zIndex: 1 },
  cancelText: { fontSize: 14, color: colors.muted },
});

const tabStyle = (on: boolean) => ({
  minHeight: 44,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
  borderBottomWidth: 2,
  borderColor: on ? colors.fg : 'transparent',
});

function AlbumCard({ album, selected, onPress }: { album: Album; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${album.name}, ${album.count} items`}
      onPress={onPress}
      testID={`album-card-${album.id}`}
      style={{
        flex: 1 / COLUMNS,
        borderWidth: selected ? 2 : 1,
        borderColor: selected ? colors.fg : colors.border,
        borderRadius: radius.md,
        overflow: 'hidden',
        backgroundColor: colors.surface,
      }}
    >
      {album.coverUri ? (
        <Image source={{ uri: album.coverUri }} style={{ aspectRatio: 16 / 10 }} resizeMode="cover" />
      ) : (
        <View style={{ aspectRatio: 16 / 10, backgroundColor: colors.border }} />
      )}
      <View style={{ padding: spacing.sm }}>
        <Text style={ui.rowTitle} numberOfLines={1}>{album.name}</Text>
        <Text style={ui.rowSub}>{album.count} {album.count === 1 ? 'item' : 'items'}</Text>
      </View>
      {selected ? (
        <View
          testID={`album-check-${album.id}`}
          style={{ position: 'absolute', top: spacing.sm, right: spacing.sm, width: 26, height: 26, borderRadius: 13, backgroundColor: colors.fg, alignItems: 'center', justifyContent: 'center' }}
        >
          <Text style={{ color: colors.onAccent }}>✓</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
