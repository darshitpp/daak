// Whole-album send (spec section 7). The native module lists the albums of the
// user's library and gives the items of one album as media refs. The refs go to
// the batch driver (`start(peerId, refs, ALBUM_SEND)`), the same path as a large
// photo pick. There is no second staging pipeline.
//
// The native methods come in Task 12b. This file reads them defensively, as
// `thumbnail.ts` does: a missing method means "albums are not supported", and
// the host then gives no album picker: Photos or Videos opens the system picker.
import { TurboModuleRegistry } from 'react-native';
import type { TurboModule } from 'react-native';
import type { StartOptions } from './batchDriver';
import type { MediaRef } from './share';

export type AlbumAccess = 'full' | 'limited' | 'denied' | 'unavailable';
export type Album = { id: string; name: string; count: number; bytes: number; coverUri?: string };

/**
 * The native contract (Task 12b). Each method resolves JSON text or a state word.
 * - `albumAccess()`: `'full' | 'limited' | 'denied'`. It does not ask the user.
 * - `requestAlbumAccess()`: asks the user once, then resolves the new state.
 * - `listAlbums()`: a JSON array of `Album`.
 * - `albumRefs(albumId, skipICloud)`: a JSON array of `MediaRef`. A Live Photo
 *   gives 2 refs (the still image and the video). An edited photo gives the
 *   edited version. A ref of an item that is only in iCloud has `iCloud: true`.
 */
type AlbumSource = TurboModule & {
  albumAccess?: () => Promise<string>;
  requestAlbumAccess?: () => Promise<string>;
  listAlbums?: () => Promise<string>;
  albumRefs?: (albumId: string, skipICloud: boolean) => Promise<string>;
};

/** A batch of an album send holds at most this count of copies. So the disk holds at most 8 copies. */
export const MAX_STAGED_COPIES = 8;
/**
 * The native side keeps at most this count of files or asset requests open at
 * one time. The driver copies one item at a time, so JS opens at most 1.
 */
export const MAX_OPEN_HANDLES = 16;

/** The plan options of an album send. */
export const ALBUM_SEND: StartOptions = { maxItems: MAX_STAGED_COPIES, skipFailed: true };

function source(): AlbumSource | null {
  return TurboModuleRegistry.get<AlbumSource>('DaakShare');
}

const METHODS = ['albumAccess', 'requestAlbumAccess', 'listAlbums', 'albumRefs'] as const;

/** True when the native module has every album method. */
export function albumsAvailable(): boolean {
  const s = source();
  return s !== null && METHODS.every((m) => typeof s[m] === 'function');
}

const STATES: readonly string[] = ['full', 'limited', 'denied'];
const asState = (v: unknown): 'full' | 'limited' | 'denied' => (typeof v === 'string' && STATES.includes(v) ? (v as 'full') : 'denied');

/**
 * The access to the library. `unavailable` when the native module has no album
 * methods. A failed native read rejects: it is not an answer, so the caller
 * keeps the last state it knows (final review A3).
 */
export async function albumAccess(): Promise<AlbumAccess> {
  const s = source();
  if (!albumsAvailable()) return 'unavailable';
  return asState(await s!.albumAccess!());
}

/** Ask the user for access. `denied` when the native module has no album methods. */
export async function requestAlbumAccess(): Promise<'full' | 'limited' | 'denied'> {
  const s = source();
  if (!albumsAvailable()) return 'denied';
  try {
    return asState(await s!.requestAlbumAccess!());
  } catch {
    return 'denied';
  }
}

const parseArray = (raw: unknown): unknown[] => {
  if (typeof raw !== 'string') return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

const isAlbum = (v: unknown): v is Album => {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  return (
    typeof a.id === 'string' && a.id !== '' && typeof a.name === 'string' && isCount(a.count) && isCount(a.bytes) &&
    (a.coverUri === undefined || typeof a.coverUri === 'string')
  );
};

const isRef = (v: unknown): v is MediaRef => {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.token === 'string' && typeof r.name === 'string' && (r.size === null || isCount(r.size)) &&
    (r.iCloud === undefined || typeof r.iCloud === 'boolean')
  );
};

/** The albums of the library. Empty when the native module has no album methods. An invalid entry is dropped. */
export async function listAlbums(): Promise<Album[]> {
  if (!albumsAvailable()) return [];
  return parseArray(await source()!.listAlbums!()).filter(isAlbum);
}

/**
 * The items of one album as media refs, the same shape as a pick. With
 * `skipICloud` an item that is only in iCloud is left out. This file filters
 * too, so a native side that ignores the flag cannot add such an item.
 */
export async function albumRefs(albumId: string, opts: { skipICloud?: boolean } = {}): Promise<MediaRef[]> {
  if (!albumsAvailable()) return [];
  const skip = opts.skipICloud === true;
  const refs = parseArray(await source()!.albumRefs!(albumId, skip)).filter(isRef);
  return skip ? refs.filter((r) => r.iCloud !== true) : refs;
}
