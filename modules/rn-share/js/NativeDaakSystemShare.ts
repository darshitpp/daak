import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  share(payloadJson: string): Promise<void>;
  /**
   * Absolute paths, in selection order. A CANCELLED panel resolves with an
   * EMPTY array and never rejects: a user dismissing a picker is not an error,
   * and a reject surfaces as a red box in the shipped app.
   *
   * Same signature the mobile `DaakShare` module already has
   * (NativeDaakShare.pickDocuments), deliberately: the composer's picker is
   * INJECTED, so both platforms hand it the identical `() => Promise<string[]>`
   * and packages/ui cannot tell them apart. It lives on THIS module, not on a
   * `DaakShare` for macOS, because js/index.ts records in prose why the mobile
   * and desktop modules must not share a barrel.
   */
  pickDocuments(multiple: boolean): Promise<string[]>;
  /**
   * The same panel as `pickDocuments`, with more than one item. Resolves JSON
   * text of `{ files: string[]; folders: string[] }`, or `null` on Cancel. The
   * paths are the picked items in place: macOS makes no copy. Never rejects.
   */
  pickFilesOrFolders(): Promise<string | null>;
  /**
   * Puts `text` on the system clipboard. Resolves `false` when the OS refused.
   */
  copyText(text: string): Promise<boolean>;
  /**
   * Returns the paths that the Finder Services entry stored, then clears them.
   */
  takePendingFiles(): Promise<string[]>;
  /**
   * A JPEG thumbnail (at most 256 px on the long side) of the photo or video at
   * `path`, as a `file://` URI in the app cache dir `thumbs`. Resolves `null`
   * for a path outside the receive store (macOS makes no picked copy), a
   * symlink, a `quarantine` path, a type that the file header does not name, an image above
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
   * The Photos picker (PHPickerViewController, macOS 13 and later). Resolves the
   * JSON text of `[{ token, name, size }]`, the shape of the mobile pickMedia.
   * The pick copies no bytes. A cancel gives `[]`. Rejects `E_PICK_BUSY` when a
   * pick is open and `E_TOO_MANY` above 8000 items. Optional: an old native
   * build has no method.
   */
  pickMedia?(): Promise<string>;
  /**
   * Copies one picked item into `<caches>/daak-send/<uuid>/<cleaned name>` and
   * resolves the absolute path of the copy. Rejects `NO_SPACE:<needed bytes>`,
   * `E_SOURCE_GONE`, `NOT_DOWNLOADED`, `E_LOAD:<error domain>:<error code>`,
   * or `E_MATERIALIZE`. No reject message
   * holds a name, a token, or a path.
   */
  materialize?(token: string): Promise<string>;
  /**
   * Deletes the slot `<caches>/daak-send/<uuid>` of a copy that materialize
   * made. Any other path does nothing. Never rejects.
   */
  discardPickedCopy?(path: string): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('DaakSystemShare');
