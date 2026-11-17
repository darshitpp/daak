/** The longest name that a row shows, in code points, with the ellipsis. */
export const NAME_MAX = 80;

// Control characters, bidi marks and isolates, and zero-width and line separators.
const HIDDEN = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2066-\u2069]/g;

/**
 * A peer sends the names, so a name can hide its true extension behind a
 * right-to-left mark. The display removes those characters and cuts the name.
 */
export function cleanName(name: string | null | undefined, max = NAME_MAX): string {
  const chars = Array.from((name ?? '').replace(HIDDEN, ''));
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}
