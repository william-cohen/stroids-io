export const MAX_NAME_LENGTH = 16;
export const DEFAULT_NAME = 'Anonymous';

/** Turn an untrusted name off the wire into one fit to show: no control or format characters, at most 16 code points. */
export function sanitizeName(raw: unknown): string {
    if (typeof raw !== 'string') return DEFAULT_NAME;
    // Drop control (Cc) and invisible format (Cf: zero-width, bidi overrides) characters,
    // trim, then cap at 16 code points (not UTF-16 units).
    const name = Array.from(raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim())
        .slice(0, MAX_NAME_LENGTH)
        .join('')
        .trim();
    return name || DEFAULT_NAME;
}
