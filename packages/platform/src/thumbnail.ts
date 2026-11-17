import NativeDaakShare from '@daak/rn-share';

/** At most this count of native decodes run at one time. */
export const THUMBNAIL_CONCURRENCY = 2;

let running = 0;
const waiting: Array<() => void> = [];

/**
 * The path of a thumbnail of `path` (at most 256 px, in the cache directory).
 * It resolves null for a failed decode, and when the native module has no
 * `makeThumbnail` (Task 9b adds it). It never rejects.
 */
export async function makeThumbnail(path: string): Promise<string | null> {
  // Read defensively: the spec does not declare the method yet.
  const native = (NativeDaakShare as unknown as { makeThumbnail?: (p: string) => Promise<string | null> }).makeThumbnail;
  if (typeof native !== 'function') return null;
  if (running < THUMBNAIL_CONCURRENCY) running += 1;
  else await new Promise<void>((go) => waiting.push(go)); // a finished call gives its slot to this call
  try {
    return (await native.call(NativeDaakShare, path)) ?? null;
  } catch {
    return null;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}
