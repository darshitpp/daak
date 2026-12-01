// The macOS photo picker of the dashboard composer (follow-up Task 4).
// RNShare.mm shows PHPickerViewController. The pick copies no bytes. The
// composer calls `materialize` for each item at send time, and the native side
// copies the item into `<caches>/daak-send/<uuid>/<name>`.
//
// Deep imports only, for the reason src/picker.ts gives: the @daak/rn-share
// barrel and the @daak/platform barrel resolve a TurboModule at module scope.
import { thumbnailThenDiscard, makeThumbnail } from '@daak/platform/src/thumbnail';
import { materializeError, parseMediaRefs, pickMediaError } from '@daak/platform/src/picked';
import type { MediaHost } from '@daak/ui';

/** The native verbs of DaakSystemShare that the media host calls. */
export type MediaNative = {
  pickMedia: () => Promise<string | null>;
  materialize: (token: string) => Promise<string>;
  discardPickedCopy: (path: string) => Promise<void>;
};

/** The media host plus the delete verb of its copies. */
export type DesktopMedia = MediaHost & { discardPickedCopy: (path: string) => Promise<void> };

// Lazy, as in src/picker.ts: the spec module calls getEnforcing at module scope.
const spec = () =>
  (require('@daak/rn-share/js/NativeDaakSystemShare') as typeof import('@daak/rn-share/js/NativeDaakSystemShare')).default;

const lazyNative: MediaNative = {
  pickMedia: () => {
    const m = spec();
    if (typeof m.pickMedia !== 'function') return Promise.reject(new Error('pickMedia is not available'));
    return m.pickMedia();
  },
  materialize: (token) => {
    const m = spec();
    if (typeof m.materialize !== 'function') return Promise.reject(new Error('E_MATERIALIZE'));
    return m.materialize(token);
  },
  discardPickedCopy: async (path) => {
    await spec().discardPickedCopy?.(path);
  },
};

/**
 * The macOS media host. It has no album verbs and no `startLarge` (ruling 4),
 * so the add menu shows `Photos or Videos` and `Files or Folders` only.
 *
 * `fits` is always true. macOS has no batch driver, so `false` only gives a
 * toast. A full disk fails the copy with `NO_SPACE`, and the composer deletes
 * the copies that it made.
 *
 * `discardPickedCopy` makes the thumbnail of the copy, then deletes it. It
 * forwards only a path that `materialize` gave. The
 * composer also calls it for a file that the Files or Folders panel picked in
 * place, and that file belongs to the user.
 */
export function desktopMedia(
  native: MediaNative = lazyNative,
  make: (path: string) => Promise<string | null> = makeThumbnail,
): DesktopMedia {
  const made = new Set<string>();
  return {
    pick: async () => {
      try {
        return parseMediaRefs(await native.pickMedia());
      } catch (e) {
        throw pickMediaError(e);
      }
    },
    materialize: async (token) => {
      let path: string;
      try {
        path = await native.materialize(token);
      } catch (e) {
        throw materializeError(e);
      }
      made.add(path);
      return path;
    },
    fits: async () => true,
    discardPickedCopy: async (path) => {
      if (!made.delete(path)) return;
      // The thumbnail first: the copy path is the source path of the sent item.
      await thumbnailThenDiscard(path, (p) => native.discardPickedCopy(p), make);
    },
  };
}

export const desktopMediaHost = desktopMedia();
export const desktopDiscardPickedCopy = desktopMediaHost.discardPickedCopy;
