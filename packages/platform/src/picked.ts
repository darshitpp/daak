/**
 * The result of the merged Files or Folders picker (iOS and macOS). A mixed
 * pick holds files and folders together. This file imports no native module,
 * so the desktop app can import it with a deep path.
 */
export type PickedItems = { files: string[]; folders: string[] };

const paths = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && p !== '') : [];

/**
 * Read the JSON text `{ files, folders }` of a native picker. Null or undefined
 * is a Cancel and gives null. Text that is not a JSON object throws `E_PICK`.
 * An entry that is not a path is dropped.
 */
export function parsePicked(raw: string | null | undefined): PickedItems | null {
  if (raw == null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error('E_PICK');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('E_PICK');
  const o = v as { files?: unknown; folders?: unknown };
  return { files: paths(o.files), folders: paths(o.folders) };
}
