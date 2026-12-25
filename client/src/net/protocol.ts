import { PROTOCOL_VERSION, decodeWelcome, welcomeProtocol } from '@stroids/shared';

/** At most one reload for a new version this often, so a server we can't read never makes a reload loop. */
export const RELOAD_EVERY_MS = 60_000;
const KEY = 'stroids.versionReloadAt';

/** Where the last reload time is kept: sessionStorage in the browser. Any access may throw. */
export interface ReloadStore {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/**
 * A Welcome frame from a server whose protocol isn't ours (or one we can't decode): this tab is
 * out of date after a deploy. Reload it, unless it was reloaded for this less than a minute ago
 * (then the caller carries on reconnecting with backoff, and we try again later).
 * Returns whether the frame is out of date.
 */
export function checkProtocol(
    frame: ArrayBuffer, store: ReloadStore | undefined, nowMs: number, reload: () => void,
): boolean {
    if (welcomeProtocol(frame) === PROTOCOL_VERSION && decodeWelcome(frame)) return false;
    let last = -Infinity;
    try {
        const v = store?.getItem(KEY);
        if (v) last = Number(v);
    } catch {
        // Storage blocked: reload anyway; the backoff still spaces out the attempts.
    }
    if (nowMs - last < RELOAD_EVERY_MS && nowMs >= last) return true;
    try {
        store?.setItem(KEY, String(nowMs));
    } catch {
        // As above.
    }
    reload();
    return true;
}
