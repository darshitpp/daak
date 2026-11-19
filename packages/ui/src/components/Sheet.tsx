import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius, spacing, ui } from '../theme';

/**
 * A bottom sheet over a scrim. The design uses it for Remove, Stop sending,
 * Preview, and Share. The caller owns `open`. The scrim and the close button
 * both call `onClose`.
 *
 * The sheet does NOT use the react-native `Modal`. react-native-macos 0.83
 * compiles the whole Fabric Modal host view out (`#if !TARGET_OS_OSX`), and a
 * Modal on the Mac crashed the app when a pairing was removed. Instead a
 * `SheetProvider` near the root draws the open sheet over the whole window.
 * Without a provider (a test, or a host that has none) the sheet draws in
 * place.
 */
type Slot = { id: symbol; key: number; node: React.ReactNode };
type Host = { show: (id: symbol, node: React.ReactNode) => void; hide: (id: symbol) => void };

const SheetHost = createContext<Host | null>(null);

/** Draws the open sheets above everything inside it, the newest on top. Mount it once, near the root. */
export function SheetProvider({ children }: { children: React.ReactNode }) {
  // A stack: a sheet that opens from inside an open sheet (the larger preview
  // of a folder row) draws over it. The first sheet stays mounted below.
  const [slots, setSlots] = useState<Slot[]>([]);
  const next = useRef(0);
  // Stable, so a sheet that reads the context never re-renders for a slot change.
  const host = useMemo<Host>(
    () => ({
      show: (id, node) =>
        setSlots((s) => {
          const at = s.findIndex((x) => x.id === id);
          if (at < 0) return [...s, { id, key: (next.current += 1), node }];
          const out = [...s];
          out[at] = { ...s[at], node };
          return out;
        }),
      hide: (id) => setSlots((s) => (s.some((x) => x.id === id) ? s.filter((x) => x.id !== id) : s)),
    }),
    [],
  );
  return (
    <SheetHost.Provider value={host}>
      <View style={styles.root}>
        {children}
        {slots.map((slot) => <View key={slot.key} style={StyleSheet.absoluteFill}>{slot.node}</View>)}
      </View>
    </SheetHost.Provider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  // Design add-sheet.html `.scrim`, `.sheet`, `.grab`, and `.sheet-title`. The app root
  // is inside a SafeAreaView, so the bottom padding is the 12 above the safe area.
  plainScrim: { backgroundColor: 'rgba(28, 28, 28, 0.45)' },
  plainSheet: {
    gap: 0,
    paddingTop: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
  },
  grab: { width: 36, height: 4, alignSelf: 'center', marginTop: 4, marginBottom: 8, borderRadius: 4, backgroundColor: colors.meta },
  plainTitle: { fontSize: 20, fontWeight: '600', letterSpacing: -0.2, lineHeight: 24, paddingTop: spacing.sm, paddingBottom: spacing.md, color: colors.fg },
});

export function Sheet({ open, title, onClose, children, actions, variant = 'default' }: {
  open: boolean;
  title?: string;
  /**
   * `plain`: the Add menu look of the design. A grab handle and no close
   * button. The scrim and the Android back button close it.
   */
  variant?: 'default' | 'plain';
  onClose: () => void;
  children?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const host = useContext(SheetHost);
  const id = useRef(Symbol('sheet')).current;

  // The Android back button closes the sheet, as the Modal's onRequestClose did.
  // On the other platforms this registers a handler that never fires.
  useEffect(() => {
    if (!open) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [open, onClose]);

  const plain = variant === 'plain';
  const body = (
    <View testID="sheet-scrim-back" style={[ui.scrim, plain ? styles.plainScrim : null]}>
      <Pressable
        testID="sheet-scrim"
        accessibilityLabel="Close sheet"
        style={{ flex: 1 }}
        onPress={onClose}
      />
      <View testID="sheet-body" style={[ui.sheet, plain ? styles.plainSheet : null]} accessibilityViewIsModal>
        {plain ? (
          <>
            <View testID="sheet-grab" style={styles.grab} />
            {title ? <Text style={styles.plainTitle} accessibilityRole="header">{title}</Text> : null}
          </>
        ) : (
        <View style={ui.sheetHead}>
          {title ? <Text style={[ui.h2, ui.fill]} accessibilityRole="header">{title}</Text> : <View style={ui.fill} />}
          <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={ui.iconbtn}>
            <Text style={ui.appbarGlyph}>×</Text>
          </Pressable>
        </View>
        )}
        {children}
        {actions ? <View style={ui.stackSm}>{actions}</View> : null}
      </View>
    </View>
  );

  // Every render hands the host the current body, so a sheet that stays open
  // shows a changed body. Closing, or unmounting the page, takes it away.
  useEffect(() => {
    if (host === null) return undefined;
    if (open) host.show(id, body);
    else host.hide(id);
    return () => host.hide(id);
  });

  if (!open || host !== null) return null;
  return <View style={StyleSheet.absoluteFill}>{body}</View>;
}
