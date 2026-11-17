/**
 * The result of the merged Files or Folders picker (iOS and macOS). A mixed
 * pick holds files and folders together. This file imports no native module,
 * so the desktop app can import it with a deep path. The photo picker parser
 * below is here for the same reason.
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

/**
 * One photo or video by reference. `iCloud` is true for an album item that is
 * only in iCloud: the copy downloads it first (Task 12a). A pick does not set it.
 */
export type MediaRef = { token: string; name: string; size: number | null; iCloud?: boolean };

const isMediaRef = (v: unknown): v is MediaRef => {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as { token?: unknown; name?: unknown; size?: unknown };
  return (
    typeof r.token === 'string' &&
    typeof r.name === 'string' &&
    (r.size === null || (typeof r.size === 'number' && Number.isFinite(r.size) && r.size >= 0))
  );
};

/**
 * Read the JSON text `[{ token, name, size }]` of a native photo picker. iOS,
 * Android, and macOS use this one parser. A value that is not text, text that
 * is not JSON, and a Cancel give `[]`. An entry that fails validation is dropped.
 */
export function parseMediaRefs(raw: unknown): MediaRef[] {
  if (typeof raw !== 'string') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter(isMediaRef) : [];
}

/** The error of a native photo pick: `E_TOO_MANY`, `E_PICK_BUSY`, or the original error. */
export function pickMediaError(e: unknown): unknown {
  const err = e as { code?: unknown; message?: unknown };
  if (err?.code === 'E_TOO_MANY' || err?.message === 'E_TOO_MANY') return new Error('E_TOO_MANY');
  if (err?.code === 'E_PICK_BUSY' || err?.message === 'a pick is open') return new Error('E_PICK_BUSY');
  return e;
}

/**
 * The error of a native copy of one picked item. The message is
 * `NO_SPACE:<needed bytes>`, `E_SOURCE_GONE`, `NOT_DOWNLOADED`,
 * `E_LOAD:<domain>:<code>`, `E_LOAD`, or `E_MATERIALIZE`. It holds no name and no URI.
 */
export function materializeError(e: unknown): Error {
  const err = e as { code?: unknown; message?: unknown };
  const message = typeof err?.message === 'string' ? err.message : '';
  if (message.startsWith('NO_SPACE:') && /^NO_SPACE:\d+$/.test(message)) return new Error(message);
  if (err?.code === 'NO_SPACE') return new Error(`NO_SPACE:${message.replace(/\D/g, '')}`);
  if (err?.code === 'E_SOURCE_GONE' || message === 'E_SOURCE_GONE') return new Error('E_SOURCE_GONE');
  // An iCloud item that did not download keeps its own code: the screen has its text.
  if (err?.code === 'NOT_DOWNLOADED' || message === 'NOT_DOWNLOADED') return new Error('NOT_DOWNLOADED');
  // macOS: a load error that is not a download error. The message keeps only
  // an error domain and a code, so the cause is visible and no path passes through.
  if (err?.code === 'E_LOAD') return new Error(/^E_LOAD:[A-Za-z][A-Za-z0-9_.]*:-?\d+$/.test(message) ? message : 'E_LOAD');
  // Any other error gets a fixed message, so no name or URI can pass through.
  return new Error('E_MATERIALIZE');
}
