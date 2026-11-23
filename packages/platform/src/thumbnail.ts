import { TurboModuleRegistry } from 'react-native';
import type { TurboModule } from 'react-native';

type ThumbSource = TurboModule & { makeThumbnail?: (path: string) => Promise<string | null> };

/**
 * The module that makes thumbnails: `DaakShare` on iOS and Android,
 * `DaakSystemShare` on macOS. `get` returns null for a module that the host did
 * not register, where `getEnforcing` throws. So this file needs no import of
 * the `@daak/rn-share` barrel, which throws on macOS.
 */
function thumbSource(): ThumbSource | null {
  return TurboModuleRegistry.get<ThumbSource>('DaakShare') ?? TurboModuleRegistry.get<ThumbSource>('DaakSystemShare');
}

/** At most this count of native decodes run at one time. */
export const THUMBNAIL_CONCURRENCY = 2;

let running = 0;
const waiting: Array<() => void> = [];

/**
 * The path of a thumbnail of `path` (at most 256 px, in the cache directory).
 * It resolves null for a failed decode, and when no native module has
 * `makeThumbnail`. It never rejects.
 */
export async function makeThumbnail(path: string): Promise<string | null> {
  // Read defensively: an old native build has no method.
  const source = thumbSource();
  const native = source?.makeThumbnail;
  if (typeof native !== 'function') return null;
  if (running < THUMBNAIL_CONCURRENCY) running += 1;
  else await new Promise<void>((go) => waiting.push(go)); // a finished call gives its slot to this call
  try {
    return (await native.call(source, path)) ?? null;
  } catch {
    return null;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/**
 * Makes the thumbnail of a picked copy, waits for it, then calls `discard`.
 * The native side names the thumbnail from the path alone, so the preview
 * finds it after the copy is gone. A failed thumbnail never stops the delete.
 * Both hosts (`discardPickedCopy` here and the macOS media host) call it. It
 * rejects only when `discard` rejects.
 */
export async function thumbnailThenDiscard(
  path: string,
  discard: (path: string) => Promise<void>,
  make: (path: string) => Promise<string | null> = makeThumbnail,
): Promise<void> {
  try {
    await make(path);
  } catch {
    // No thumbnail. The tile shows. The copy is deleted anyway.
  }
  await discard(path);
}

type ThumbDiscard = TurboModule & { discardThumbnail?: (path: string) => Promise<void> };

/**
 * Deletes one thumbnail from `<caches>/thumbs`. The native side accepts only a
 * file name that makeThumbnail makes, directly in that dir. A missing native
 * method does nothing. It never rejects.
 */
export async function discardThumbnail(path: string): Promise<void> {
  try {
    const source = thumbSource() as ThumbDiscard | null;
    const native = source?.discardThumbnail;
    if (typeof native === 'function') await native.call(source, path);
  } catch {
    // A thumbnail that stays goes with the 7-day sweep.
  }
}

/** The fields of a thread item that the notification thumbnail reads. */
export interface NotifyThumbItem {
  type: 'text' | 'file';
  name: string | null;
  state: 'pending' | 'receiving' | 'verifying' | 'done' | 'failed' | 'quarantined';
  destPath: string | null;
  direction?: 'in' | 'out';
}

export interface NotifyThumbOptions {
  /** The peer has a trusted pairing. A pending or unpaired peer gives null. */
  peerPaired: boolean;
  /** Reads again after the decode. False means the transfer is gone. */
  stillThere?: () => Promise<boolean>;
  /** Deletes a thumbnail of a transfer that is gone. */
  discard?: (thumbPath: string) => Promise<void>;
}

// Keep these equal to previewKind in packages/ui/src/components/Preview.tsx.
const NOTIFY_IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp']);
const NOTIFY_VIDEO = new Set(['mp4', 'mov', 'm4v', 'webm', '3gp']);
/** At most this count of decodes for one notification. */
const NOTIFY_MAX_TRIES = 3;

function isMedia(name: string | null): boolean {
  if (name === null) return false;
  const dot = name.lastIndexOf('.');
  const ext = dot < 0 ? '' : name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  return NOTIFY_IMAGE.has(ext) || NOTIFY_VIDEO.has(ext);
}

/** An absolute file path with no `..` part and no NUL. */
function safePath(path: string | null): path is string {
  return path !== null && path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..');
}

/**
 * The thumbnail of the first received image or video in state `done`, or null.
 * A failed decode tries the next item, at most 3 decodes. When `stillThere`
 * gives false after the decode, `discard` deletes the thumbnail and the result
 * is null. It never throws.
 */
export async function thumbForNotification(
  items: readonly NotifyThumbItem[],
  make: (path: string) => Promise<string | null>,
  opts: NotifyThumbOptions,
): Promise<string | null> {
  try {
    if (!opts.peerPaired) return null;
    let tries = 0;
    for (const item of items) {
      if (item.type !== 'file' || item.state !== 'done' || item.direction === 'out') continue;
      if (!isMedia(item.name) || !safePath(item.destPath)) continue;
      if (tries >= NOTIFY_MAX_TRIES) return null;
      tries += 1;
      const thumb = await make(item.destPath).catch(() => null);
      if (!thumb) continue;
      // A second read that rejects counts as "gone": the file is deleted.
      if (opts.stillThere && !(await opts.stillThere().catch(() => false))) {
        await opts.discard?.(thumb);
        return null;
      }
      return thumb;
    }
    return null;
  } catch {
    return null;
  }
}

/** The engine reads of `notificationThumb`. */
export interface NotifyThumbEngine {
  devices(): Promise<Array<{ deviceId: string; paired?: boolean }>>;
  listThread(
    peerDeviceId: string,
    opts?: { limit?: number },
  ): Promise<{ items: Array<NotifyThumbItem & { transferId: string }> }>;
}

/**
 * The notification thumbnail of one received transfer, or null. It reads the
 * items and the pairing from the engine. It reads the items again after the
 * decode: a transfer whose item is no longer `done` loses its thumbnail file.
 * It never throws.
 */
export async function notificationThumb(
  engine: NotifyThumbEngine,
  entry: { transferId: string; peerDeviceId: string },
  make: (path: string) => Promise<string | null> = makeThumbnail,
  discard: (path: string) => Promise<void> = discardThumbnail,
): Promise<string | null> {
  try {
    const items = async () =>
      (await engine.listThread(entry.peerDeviceId, { limit: 200 })).items.filter((i) => i.transferId === entry.transferId);
    const peer = (await engine.devices()).find((d) => d.deviceId === entry.peerDeviceId);
    return await thumbForNotification(await items(), make, {
      peerPaired: peer?.paired === true,
      stillThere: async () => (await items()).some((i) => i.type === 'file' && i.state === 'done'),
      discard,
    });
  } catch {
    return null;
  }
}
