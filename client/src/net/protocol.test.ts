import { describe, expect, it } from 'vitest';
import { MsgType, PROTOCOL_VERSION, encodeWelcome } from '@stroids/shared';
import { RELOAD_EVERY_MS, checkProtocol } from './protocol';

function store() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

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
    it('lets our own Welcome through', () => {
        let reloads = 0;
        expect(checkProtocol(ours, store(), 0, () => reloads++)).toBe(false);
        expect(reloads).toBe(0);
    });

    it('reloads for a newer or older server, at most once a minute', () => {
        const s = store();
        let reloads = 0;
        const reload = () => reloads++;
        expect(checkProtocol(newer, s, 1_000_000, reload)).toBe(true);
        expect(reloads).toBe(1);
        // The reload didn't help (a deploy still rolling out): wait.
        expect(checkProtocol(older, s, 1_000_000 + RELOAD_EVERY_MS - 1, reload)).toBe(true);
        expect(reloads).toBe(1);
        expect(checkProtocol(older, s, 1_000_000 + RELOAD_EVERY_MS, reload)).toBe(true);
        expect(reloads).toBe(2);
    });

    it('still reloads when storage is blocked', () => {
        let reloads = 0;
        const blocked = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
        expect(checkProtocol(newer, blocked, 5, () => reloads++)).toBe(true);
        expect(reloads).toBe(1);
    });
});
