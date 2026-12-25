import { PROTOCOL_VERSION, decodeWelcome, welcomeProtocol } from '@stroids/shared';

/**
 * A page reloads for a new version only once it has been open this long, so a server we can't
 * read never makes a reload loop: at most one reload a minute, with nothing to store (or to fail).
 */
export const RELOAD_EVERY_MS = 60_000;

/**
 * A Welcome frame from a server whose protocol isn't ours (or one we can't decode): this tab is
 * out of date after a deploy. Reload it if the page has been open at least RELOAD_EVERY_MS
 * (`pageAgeMs`: performance.now()); otherwise the caller carries on reconnecting, and the next
 * Welcome asks again. Returns whether the frame is out of date.
 */
export function checkProtocol(frame: ArrayBuffer, pageAgeMs: number, reload: () => void): boolean {
    if (welcomeProtocol(frame) === PROTOCOL_VERSION && decodeWelcome(frame)) return false;
    if (pageAgeMs >= RELOAD_EVERY_MS) reload();
    return true;
}
