import { describe, expect, it } from 'vitest';
import {
    MAX_CLIENT_MESSAGE_BYTES, MAX_NAME_BYTES, MsgType, NO_INPUT_LEAD, createShip,
    decodeEnter, decodeHello, decodeInput, decodeLeave, decodeSnapshot, decodeWelcome,
    encodeEnter, encodeHello, encodeInput, encodeLeave, encodeSnapshot, encodeWelcome, messageType, stepShip,
} from '../src';

const ship = () => {
    const s = createShip(1234.5, 6789.25, 1000);
    for (let i = 0; i < 10; i++) stepShip(s, 1 | 4);
    return s;
};

describe('wire codec', () => {
    it('round-trips every message', () => {
        expect(decodeHello(encodeHello('Ada 🚀'))).toEqual({ name: 'Ada 🚀' });
        expect(decodeInput(encodeInput(4_000_000_000, 123456, 5))).toEqual({ seq: 4_000_000_000, tick: 123456, bits: 5 });
        const w = { you: 65535, tick: 99, epochMs: 1766448000000.5, seed: 0xdeadbeef };
        expect(decodeWelcome(encodeWelcome(w))).toEqual(w);
        const snap = { tick: 7, ackSeq: 6, inputLead: -3, you: ship() };
        const others = [{ id: 2, ship: ship() }, { id: 3, ship: createShip(0, 0) }];
        expect(decodeSnapshot(encodeSnapshot(snap, others))).toEqual({ ...snap, others });
    });

    it('has the documented sizes', () => {
        expect(encodeInput(1, 1, 1).byteLength).toBe(10);
        expect(encodeWelcome({ you: 1, tick: 1, epochMs: 1, seed: 1 }).byteLength).toBe(19);
        expect(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, you: ship() }, []).byteLength).toBe(31);
        expect(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, you: ship() }, [{ id: 1, ship: ship() }]).byteLength).toBe(52);
    });

    it('cuts long names on a code point boundary and stays under the client cap', () => {
        const buf = encodeHello('🚀'.repeat(40));
        expect(buf.byteLength).toBeLessThanOrEqual(MAX_CLIENT_MESSAGE_BYTES);
        expect(decodeHello(buf)!.name).toBe('🚀'.repeat(MAX_NAME_BYTES / 4));
    });

    it('never encodes a real lead as NO_INPUT_LEAD', () => {
        const lead = (inputLead: number) => decodeSnapshot(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead, you: ship() }, []))!.inputLead;
        expect([lead(126), lead(127 + 1), lead(1000), lead(-1000)]).toEqual([126, 126, 126, -128]);
        expect(lead(NO_INPUT_LEAD)).toBe(NO_INPUT_LEAD);
    });

    it('reuses a buffer passed in', () => {
        const into = new ArrayBuffer(1000);
        expect(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, you: ship() }, [], into).buffer).toBe(into);
    });

    it('rejects malformed frames with null, never throwing', () => {
        const bad: Uint8Array[] = [
            new Uint8Array([]),
            new Uint8Array([MsgType.Hello]),
            new Uint8Array([MsgType.Hello, 5, 65]), // short
            new Uint8Array([MsgType.Hello, 1, 0xff]), // bad UTF-8
            new Uint8Array([MsgType.Hello, 100, ...new Array(100).fill(65)]), // too long
            new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0]), // short
            new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0, 0x10]), // reserved high bits
            new Uint8Array([MsgType.Welcome, 0, 0]),
            new Uint8Array([MsgType.Snapshot, 1, 2, 3]),
            new Uint8Array(new Uint8Array(encodeInput(1, 1, 1))).map((b, i) => (i === 0 ? 99 : b)),
        ];
        for (const b of bad) {
            for (const decode of [decodeHello, decodeInput, decodeWelcome, decodeSnapshot]) {
                expect(decode(b)).toBeNull();
            }
        }
        // A snapshot whose count claims more ships than it carries, and one with a NaN.
        const snap = new Uint8Array(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, you: ship() }, []));
        const lying = snap.slice();
        lying[29] = 5;
        expect(decodeSnapshot(lying)).toBeNull();
        const nan = snap.slice();
        new DataView(nan.buffer).setFloat32(10, NaN, true);
        expect(decodeSnapshot(nan)).toBeNull();
        expect(messageType(new Uint8Array([]))).toBeNull();
    });

    it('round-trips Enter and Leave, and rejects malformed ones', () => {
        expect(decodeEnter(encodeEnter(65535, 'Ada 🚀'))).toEqual({ id: 65535, name: 'Ada 🚀' });
        expect(decodeEnter(encodeEnter(1, ''))).toEqual({ id: 1, name: '' });
        expect(decodeLeave(encodeLeave(4242))).toEqual({ id: 4242 });
        expect(encodeLeave(1).byteLength).toBe(3);
        expect(encodeEnter(1, 'abc').byteLength).toBe(7);
        // Long names are cut on a code point boundary, like Hello.
        expect(decodeEnter(encodeEnter(1, '🚀'.repeat(40)))!.name).toBe('🚀'.repeat(MAX_NAME_BYTES / 4));
        const enter = new Uint8Array(encodeEnter(1, 'abc'));
        expect(decodeEnter(enter.slice(0, 6))).toBeNull();
        const lying = enter.slice();
        lying[3] = 9;
        expect(decodeEnter(lying)).toBeNull();
        const badUtf8 = enter.slice();
        badUtf8[4] = 0xff;
        expect(decodeEnter(badUtf8)).toBeNull();
        expect(decodeLeave(new Uint8Array([MsgType.Leave, 1]))).toBeNull();
        expect(decodeLeave(encodeEnter(1, 'abc'))).toBeNull();
        expect(decodeEnter(encodeLeave(1))).toBeNull();
    });
});
