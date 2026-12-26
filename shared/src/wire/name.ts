/** A name is at most this many code points (not UTF-16 units, not bytes). */
export const MAX_NAME_LENGTH = 16;
export const DEFAULT_NAME = 'Anonymous';

/** A leading tag that marks a bot (`[bot] Vega`, and `[ace]` for the better ones): a person can't wear one. */
const BOT_TAG = /^\s*\[\s*(?:bot|ace)\s*\]/i;

/**
 * Turn an untrusted name into one fit to show: no control or format characters (zero-width, bidi
 * overrides), no leading `[bot]` or `[ace]`, trimmed, at most 16 code points. '' if nothing is left.
 */
export function cleanName(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    let name = raw.replace(/[\p{Cc}\p{Cf}]/gu, '');
    // Tags come off one after another: `[bot] [ace] x` is `x`.
    while (BOT_TAG.test(name)) name = name.replace(BOT_TAG, '');
    return Array.from(name.trim()).slice(0, MAX_NAME_LENGTH).join('').trim();
}

/**
 * `cleanName`, or `DEFAULT_NAME` when nothing is left. The server runs this on every Hello and Rename; the
 * client runs the same code, so the name it keeps is the name the others see.
 */
export function sanitizeName(raw: unknown): string {
    return cleanName(raw) || DEFAULT_NAME;
}
