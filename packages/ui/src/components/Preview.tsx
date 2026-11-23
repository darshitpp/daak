import React, { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import type { ThreadItem } from '@daak/core';
import { colors, ui } from '../theme';
import { humanBytes } from '../screens/quarantine-facts';
import { Sheet } from './Sheet';
import { cleanName } from './clean-name';

/** The host decoder. It resolves a thumbnail path, or null for a failed decode. */
export type MakeThumbnail = (path: string) => Promise<string | null>;
/** A memoized decoder. The size is part of the key, so a changed file decodes again. */
export type ThumbFor = (path: string, size: number | null) => Promise<string | null>;

const IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp']);
const VIDEO = new Set(['mp4', 'mov', 'm4v', 'webm', '3gp']);

/** The extension after the last dot, with only ASCII letters and digits, in lower case. */
function cleanExt(name: string | null): string {
  if (name === null) return '';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

export function previewKind(name: string | null): 'image' | 'video' | 'file' {
  const ext = cleanExt(name);
  return IMAGE.has(ext) ? 'image' : VIDEO.has(ext) ? 'video' : 'file';
}

/**
 * The tile text: the extension in upper case, at most 4 characters. A peer
 * sends the name, so bidi marks and control characters go away.
 */
export function extLabel(name: string | null): string {
  return cleanExt(name).slice(0, 4).toUpperCase() || 'FILE';
}

/**
 * The file to decode, or null. A held item never decodes: an untrusted image
 * parser is a risk. A received item decodes only after `done`. The sender has
 * the file, so a sent item can decode in each state.
 */
export function previewPath(item: ThreadItem): string | null {
  if (item.type !== 'file' || item.state === 'quarantined') return null;
  if (item.direction === 'in' && item.state !== 'done') return null;
  // A sent item has no destPath. Open, Share and the folder sheet read
  // destPath, so a sender file must not use it. Only the preview reads
  // sourcePath.
  const path = item.direction === 'out' ? item.sourcePath ?? null : item.destPath;
  if (path === null) return null;
  return previewKind(item.name) === 'file' ? null : path;
}

/** One decode for each file for the life of the screen. */
export function memoThumbs(make: MakeThumbnail): ThumbFor {
  const memo = new Map<string, Promise<string | null>>();
  return (path, size) => {
    const key = `${path}:${size ?? ''}`;
    let p = memo.get(key);
    if (p === undefined) {
      p = make(path).catch(() => null);
      memo.set(key, p);
    }
    return p;
  };
}

/** The keys of the rows that overlap the viewport from `top` for `height`. */
export function visibleKeys(boxes: Map<string, { y: number; h: number }>, top: number, height: number): Set<string> {
  const out = new Set<string>();
  for (const [key, b] of boxes) if (b.y < top + height && b.y + b.h > top) out.add(key);
  return out;
}

const uriOf = (p: string) => (p.startsWith('/') ? `file://${p}` : p);

const styles = StyleSheet.create({
  chipBox: { width: 24, height: 24, borderRadius: 6, overflow: 'hidden', backgroundColor: colors.border },
  box: { width: 56, height: 56, borderRadius: 10, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.border },
  big: { width: '100%', aspectRatio: 1, borderRadius: 12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.border },
  img: { width: '100%', height: '100%' },
  ext: { fontSize: 12, fontWeight: '700', letterSpacing: 0.5, color: colors.fg },
  extBig: { fontSize: 32, fontWeight: '700', color: colors.fg },
  play: { position: 'absolute', color: '#fff', fontSize: 18, textShadowColor: 'rgba(0,0,0,0.5)', textShadowRadius: 3 },
});

/**
 * The thumbnail or the extension tile of a file item (design
 * `thread-previews.html`). It asks for a thumbnail only when the row is on
 * screen. A tap opens a larger view.
 */
export function Preview({ item, visible, thumb }: { item: ThreadItem; visible: boolean; thumb?: ThumbFor }) {
  const path = previewPath(item);
  const want = visible && path !== null && thumb !== undefined;
  const [got, setGot] = useState<{ path: string; uri: string | null } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!want || thumb === undefined || path === null) return undefined;
    let live = true;
    void thumb(path, item.size).then((uri) => { if (live) setGot({ path, uri }); });
    return () => { live = false; };
  }, [want, thumb, path, item.size]);

  // A result for another path, or for an item that is now held, does not show.
  const uri = got !== null && path !== null && got.path === path ? got.uri : null;
  // A peer sends the name, so the title and the label show the cleaned name.
  const name = cleanName(item.name ?? 'file') || 'file';
  const video = previewKind(item.name) === 'video';
  const face = (big: boolean) =>
    uri !== null ? (
      <>
        <Image testID={big ? 'preview-large-image' : 'preview-image'} source={{ uri: uriOf(uri) }} style={styles.img} resizeMode={big ? 'contain' : 'cover'} />
        {video ? <Text style={styles.play}>{'▶'}</Text> : null}
      </>
    ) : (
      <Text testID={big ? 'preview-large-tile' : 'preview-tile'} style={big ? styles.extBig : styles.ext}>{extLabel(item.name)}</Text>
    );

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open the preview of ${name}`}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.box, pressed ? ui.pressed : null]}
      >
        {face(false)}
      </Pressable>
      {/* Mounted only while open: a closed Sheet still talks to the host on each render. */}
      {open ? (
        <Sheet open title={name} onClose={() => setOpen(false)}>
          <View testID="preview-large" style={styles.big}>{face(true)}</View>
          {item.size !== null ? <Text style={ui.hint}>{humanBytes(item.size)}</Text> : null}
        </Sheet>
      ) : null}
    </>
  );
}

/**
 * A small thumbnail for a composer chip. It has no tap, because the chip
 * itself removes the file. It shows nothing when the item has no preview
 * (a text file) or the decode fails, so the chip keeps only its name.
 */
export function ChipThumb({ item, thumb }: { item: ThreadItem | undefined; thumb?: ThumbFor }) {
  const path = item === undefined ? null : previewPath(item);
  const [got, setGot] = useState<{ path: string; uri: string | null } | null>(null);
  useEffect(() => {
    if (item === undefined || thumb === undefined || path === null) return undefined;
    let live = true;
    void thumb(path, item.size).then((uri) => { if (live) setGot({ path, uri }); });
    return () => { live = false; };
  }, [thumb, path, item?.size]);
  if (got === null || path === null || got.path !== path || got.uri === null) return null;
  return (
    <View style={styles.chipBox}>
      <Image testID="chip-thumb-image" source={{ uri: uriOf(got.uri) }} style={styles.img} resizeMode="cover" />
    </View>
  );
}
