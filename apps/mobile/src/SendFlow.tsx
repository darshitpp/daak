/**
 * The composer's file picker, injected by the app.
 *
 * The composer lives in the shared ThreadScreen now, and DaakUiApp threads its
 * picker down as a prop. packages/ui must not import a TurboModule, so the real
 * pickFiles stays here and App.tsx hands it over.
 *
 * ponytail: delete this file with the shell's next rename. It exists so the
 * imports below keep working while that is a separate concern.
 */
import {
  ALBUM_SEND,
  DEFAULT_ITEM_BYTES,
  albumAccess,
  albumRefs,
  albumsAvailable,
  listAlbums,
  requestAlbumAccess,
  fits,
  freeBytes,
  materializeMedia,
  pickFiles,
  pickFilesOrFolders,
  pickFolder,
  pickMedia,
} from '@daak/platform';
import type { AlbumHost, BatchHost, MediaHost } from '@daak/ui';
import { Linking, Platform } from 'react-native';
import { batchDriver, dropComposerMedia, holdComposerMedia, onBatchChange } from './bootstrap';

export const pickAttachedFiles = (): Promise<string[]> => pickFiles(true);

/** The folder picker of the composer menu. It copies the folder and resolves the path of the copy. */
export const pickAttachedFolder = (): Promise<string | null> => pickFolder();

/**
 * The merged Files or Folders picker of the iOS composer menu. It copies each
 * pick. Android has no merged picker, so App.tsx gives this to iOS only.
 */
export const pickAttachedAnything = () => pickFilesOrFolders();

/**
 * The photo picker of the composer menu. `fits` compares the picked sizes with
 * the free space. Android denies the hard link, so staging copies each file and
 * a send needs about twice its size there. iOS stages with a hard link.
 */
export const attachedMedia: MediaHost = {
  pick: pickMedia,
  materialize: materializeMedia,
  // The driver does not give back the grant of a ref that a composer holds (item A).
  hold: holdComposerMedia,
  // Gives back the Android read grants of refs that left the composer. The
  // driver keeps the grants that a plan or another composer holds (F2, item A).
  // Before the engine starts no saved plan is read, so nothing is given back.
  release: async (tokens) => {
    dropComposerMedia(tokens);
    let d: ReturnType<typeof batchDriver>;
    try {
      d = batchDriver();
    } catch {
      return;
    }
    await d.release(tokens);
  },
  fits: async (refs) => {
    const total = refs.reduce((n, r) => n + (r.size ?? DEFAULT_ITEM_BYTES), 0);
    return fits(total * (Platform.OS === 'android' ? 2 : 1), await freeBytes());
  },
  // A selection that does not fit goes to the driver. The screen maps the errors.
  // An album always goes here. Its batches hold at most 8 items, and an item
  // that cannot be read is left out.
  startLarge: async (peerId, refs, opts) => {
    const d = batchDriver();
    await (opts?.album === true ? d.start(peerId, refs, ALBUM_SEND) : d.start(peerId, refs));
  },
};

/** The state of a large send, for the waiting row in the thread. */
export const batchHost: BatchHost = {
  // The driver does not exist before the engine starts. No plan shows until then.
  status: (peerId) => {
    try {
      return batchDriver().status(peerId);
    } catch (e) {
      if (e instanceof Error && e.message === 'NOT_READY') return null;
      throw e;
    }
  },
  retry: (peerId) => batchDriver().retry(peerId),
  stop: (peerId) => batchDriver().stop(peerId),
  subscribe: onBatchChange,
  // Before the engine starts no plan ran, so nothing was left out.
  takeSkipped: (peerId) => {
    try {
      return batchDriver().takeSkipped(peerId);
    } catch (e) {
      if (e instanceof Error && e.message === 'NOT_READY') return 0;
      throw e;
    }
  },
};

const albumHost: AlbumHost = {
  access: albumAccess,
  request: requestAlbumAccess,
  list: listAlbums,
  refs: albumRefs,
  // Only iOS can hold an item in iCloud. The shared screen has no platform check.
  iCloud: Platform.OS === 'ios',
  openSettings: () => {
    void Promise.resolve(Linking.openSettings()).catch(() => {});
  },
};

/**
 * The album verbs, or undefined when the native module has no album methods
 * (Task 12b adds them). Photos or Videos then opens the system picker.
 */
export function attachedAlbums(): AlbumHost | undefined {
  return albumsAvailable() ? albumHost : undefined;
}
