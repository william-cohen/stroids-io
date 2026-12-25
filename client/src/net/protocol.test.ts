import { describe, expect, it } from 'vitest';
import { MsgType, PROTOCOL_VERSION, encodeWelcome } from '@stroids/shared';
import { RELOAD_EVERY_MS, checkProtocol } from './protocol';

const ours = encodeWelcome({ you: 1, tick: 1, epochMs: 1, seed: 1 });
const newer = (() => {
    const b = new Uint8Array(ours.slice(0));
    b[1] = PROTOCOL_VERSION + 1;
    return b.buffer;
})();
/** What the server sent before the protocol byte: 19 bytes. */
const older = (() => {
    const b = new Uint8Array(19);
    b[0] = MsgType.Welcome;
    b[1] = PROTOCOL_VERSION; // the low byte of `you`, which can look like ours
    return b.buffer;
})();

describe('checkProtocol', () => {
    it('lets our own Welcome through, however old the page', () => {
        let reloads = 0;
        expect(checkProtocol(ours, 0, () => reloads++)).toBe(false);
        expect(checkProtocol(ours, 1e9, () => reloads++)).toBe(false);
        expect(reloads).toBe(0);
    });

    it('reloads for a newer or older server, only once the page has been open a minute', () => {
        let reloads = 0;
        const reload = () => reloads++;
        // Just loaded (maybe by the last reload, mid-deploy): wait, and ask again at the next Welcome.
        expect(checkProtocol(newer, 0, reload)).toBe(true);
        expect(checkProtocol(older, RELOAD_EVERY_MS - 1, reload)).toBe(true);
        expect(reloads).toBe(0);
        expect(checkProtocol(older, RELOAD_EVERY_MS, reload)).toBe(true);
        expect(checkProtocol(newer, RELOAD_EVERY_MS * 3, reload)).toBe(true);
        expect(reloads).toBe(2);
    });
});
