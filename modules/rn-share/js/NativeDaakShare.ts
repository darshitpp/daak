import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  present(text: string, urls: string[], mime: string): Promise<void>;
  pickDocuments(multiple: boolean): Promise<string[]>;
  /**
   * Ask the user for ONE folder. Resolves the folder's path, or `null` when the
   * user cancels. Rejects with message `NO_SPACE:<needed bytes>` when the
   * private copy does not fit, `EMPTY` when the folder holds no file, or
   * `NOT_DOWNLOADED` (iOS only) when an iCloud Drive file is not on the device.
   *
   * Required: iOS and Android implement it. macOS does not register this
   * module (it uses DaakSystemShare), so the facade still checks for it.
   */
  pickFolder(): Promise<string | null>;
  /**
   * Ask the user for files and folders in one picker (iOS only). Resolves JSON
   * text of `{ files: string[]; folders: string[] }`, or `null` on cancel. Each
   * path is a private copy in `<caches>/daak-send/<uuid>/`. Rejects with the
   * codes of `pickFolder`. Optional: Android has no merged picker.
   */
  pickFilesOrFolders?(): Promise<string | null>;
  /**
   * Ask the user for photos and videos. Resolves JSON text of
   * `Array<{ token: string; name: string; size: number | null }>`. The pick
   * copies nothing. A cancel gives `[]`. Required: the facade still checks for
   * it, because macOS does not register this module.
   */
  pickMedia(): Promise<string>;
  /**
   * Copy ONE picked item into `<cache>/daak-send/<uuid>/` and resolve the
   * absolute path of the copy. Rejects with code `NO_SPACE` (message
   * `NO_SPACE:<needed bytes>`), `E_SOURCE_GONE`, or `E_MATERIALIZE`.
   */
  materialize(token: string): Promise<string>;
  /**
   * Give back the persisted read grants of picked media. `tokensJson` is JSON
   * text of `string[]` (the tokens of `pickMedia`). A bad entry is ignored.
   * Android only: iOS holds no URI grants and resolves at once. Never rejects.
   */
  releaseMedia(tokensJson: string): Promise<void>;
  /**
   * A JPEG thumbnail (at most 256 px on the long side) of the photo or video at
   * `path`, as a `file://` URI in the app cache dir `thumbs`. Resolves `null`
   * for a path outside the receive store and the picked-copy dir, a symlink, a
   * `quarantine` path, a type that the file header does not name, an image above
   * 64 megapixels or 256 MiB, a decode that takes more than 5 s, and every
   * failure. Never rejects.
   */
  makeThumbnail(path: string): Promise<string | null>;
  /**
   * Deletes one thumbnail that makeThumbnail made: a cache name directly in
   * `<caches>/thumbs`. Any other path does nothing. Never rejects. Optional:
   * an old native build has no method (Task 3).
   */
  discardThumbnail?(path: string): Promise<void>;
  /**
   * The album methods (spec section 7). Optional: the facade
   * (`packages/platform/src/albums.ts`) treats a missing method as "albums are
   * not supported". iOS and Android implement all four. Read access only.
   *
   * `albumAccess` resolves `'full' | 'limited' | 'denied'`. It never asks the
   * user. A state that was never asked gives `'denied'`.
   */
  albumAccess?(): Promise<string>;
  /** Asks the user for read access once, then resolves the state word. */
  requestAlbumAccess?(): Promise<string>;
  /**
   * JSON text of `Array<{ id; name; count; bytes }>`. `count` and `bytes`
   * count a Live Photo as 2 items. `bytes: 0` is an unknown size (iOS always
   * gives 0, so the list stays fast). `[]` without access.
   */
  listAlbums?(): Promise<string>;
  /**
   * JSON text of `Array<{ token; name; size: number | null; iCloud?: true }>`.
   * Each token goes to `materialize`. A Live Photo gives 2 refs. An unknown
   * album id gives `[]`. With `skipICloud`, an iCloud-only item is left out.
   */
  albumRefs?(albumId: string, skipICloud: boolean): Promise<string>;
  consumePendingInbox(): Promise<string>;
  /** Drains ONLY `share-inbox/intent-sends/`. Never touches `batches/`. */
  consumeIntentSends(): Promise<string>;
  /** Publishes the peer list: Android shortcuts, iOS App Group `pairedDevices`. */
  updateShortcutTargets(devicesJson: string): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('DaakShare');
