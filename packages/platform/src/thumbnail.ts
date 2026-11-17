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
