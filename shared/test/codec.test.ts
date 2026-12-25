import { describe, expect, it } from 'vitest';
import {
    MAX_CLIENT_MESSAGE_BYTES, MAX_NAME_BYTES, MsgType, NO_INPUT_LEAD, createShip,
    decodeEnter, decodeHello, decodeInput, decodeLeave, decodeSnapshot, decodeWelcome,
    encodeEnter, encodeHello, encodeInput, encodeLeave, encodeSnapshot, encodeWelcome, messageType, stepShip,
    decodeDied, decodeLeader, encodeDied, encodeLeader, killShip,
    LockKind, NO_LOCK, PROTOCOL_VERSION, Threat, WELCOME_BYTES, welcomeProtocol,
    DeathCause, EffectKind, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST, KILL_POINTS, ShotResult,
    decodeEffect, decodeRockBroken, decodeShot, encodeEffect, encodeRockBroken, encodeShot,
    MISSILE_LIFE_TICKS, MissileEnd, decodeMissileGone, encodeMissileGone, snapshotBytes,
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
        const dead = ship();
        killShip(dead, 4_000_000_000);
        dead.score = 0;
        const scored = ship();
        scored.score = 123_456_789;
        scored.respawnTick = 77;
        scored.grace = true;
        scored.shielded = true;
        scored.shieldLinger = 17;
        Object.assign(scored, { lasers: 3, thrusters: 2, missile: true, bubble: true, bubbleReadyTick: 4_000_000_004 });
        const snap = { tick: 7, ackSeq: 6, inputLead: -3, leaderId: 65535, leaderScore: 4_000_000_001, lock: { kind: LockKind.Rock, id: 498, since: 4_000_000_002 }, laserReady: 4_000_000_003, missileReady: 4_000_000_005, you: scored };
        const others = [{ id: 2, threat: Threat.None, ship: ship() }, { id: 3, threat: Threat.Locking, ship: createShip(0, 0) }, { id: 4, threat: Threat.Locked, ship: dead }];
        const missiles = [
            { id: 65535, shooter: 2, target: 3, x: Math.fround(1234.5678), y: Math.fround(-0.25), angle: 4095, born: 7 - MISSILE_LIFE_TICKS },
            { id: 1, shooter: 65535, target: 0, x: 0, y: 10000, angle: 0, born: 7 },
        ];
        expect(decodeSnapshot(encodeSnapshot(snap, others, undefined, missiles))).toEqual({ ...snap, others, missiles });
    });

    it('has the documented sizes', () => {
        expect(encodeInput(1, 1, 1).byteLength).toBe(10);
        expect(encodeWelcome({ you: 1, tick: 1, epochMs: 1, seed: 1 }).byteLength).toBe(20);
        // The header is 46 bytes before the lock and the laser, plus 7 for the lock, 4 for laserReady, 4 for
        // missileReady and 5 for the loadout in the ship; each other ship 33, plus 3 for its id and threat;
        // then 2 for the missile count and 17 a missile.
        const header = { tick: 1, ackSeq: 1, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() };
        expect(encodeSnapshot(header, []).byteLength).toBe(68);
        expect(encodeSnapshot(header, [{ id: 1, ship: ship() }]).byteLength).toBe(104);
        const m = { id: 1, shooter: 2, target: 3, x: 0, y: 0, angle: 0, born: 1 };
        expect(encodeSnapshot(header, [{ id: 1, ship: ship() }], undefined, [m, m]).byteLength).toBe(104 + 2 * 17);
        expect(snapshotBytes(1, 2)).toBe(104 + 2 * 17);
        expect(encodeMissileGone({ id: 1, shooter: 2, tick: 1, x: 0, y: 0, why: MissileEnd.Rock, struck: 3 }).byteLength).toBe(20);
    });

    it('puts the protocol in byte 1 of Welcome, and decodes no Welcome of another', () => {
        const w = new Uint8Array(encodeWelcome({ you: 1, tick: 1, epochMs: 1, seed: 1 }));
        expect(welcomeProtocol(w)).toBe(PROTOCOL_VERSION);
        // The Welcome of protocol 1 (before the byte): 19 bytes, `you` where the version is now (any `you` but
        // the version's own number; one that is would still fail on length).
        const v1 = new Uint8Array(19);
        v1[0] = MsgType.Welcome;
        v1[1] = 9;
        expect(decodeWelcome(v1)).toBeNull();
        expect(welcomeProtocol(v1)).not.toBe(PROTOCOL_VERSION);
        const next = w.slice();
        next[1] = PROTOCOL_VERSION + 1;
        expect(decodeWelcome(next)).toBeNull();
        expect(welcomeProtocol(next)).toBe(PROTOCOL_VERSION + 1);
        const longer = new Uint8Array(WELCOME_BYTES + 4);
        longer.set(next);
        expect(welcomeProtocol(longer)).toBe(PROTOCOL_VERSION + 1);
        expect(welcomeProtocol(new Uint8Array(encodeInput(1, 1, 1)))).toBeNull();
    });

    it('cuts long names on a code point boundary and stays under the client cap', () => {
        const buf = encodeHello('🚀'.repeat(40));
        expect(buf.byteLength).toBeLessThanOrEqual(MAX_CLIENT_MESSAGE_BYTES);
        expect(decodeHello(buf)!.name).toBe('🚀'.repeat(MAX_NAME_BYTES / 4));
    });

    it('never encodes a real lead as NO_INPUT_LEAD', () => {
        const lead = (inputLead: number) => decodeSnapshot(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() }, []))!.inputLead;
        expect([lead(126), lead(127 + 1), lead(1000), lead(-1000)]).toEqual([126, 126, 126, -128]);
        expect(lead(NO_INPUT_LEAD)).toBe(NO_INPUT_LEAD);
    });

    it('reuses a buffer passed in', () => {
        const into = new ArrayBuffer(1000);
        expect(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() }, [], into).buffer).toBe(into);
    });

    it('rejects malformed frames with null, never throwing', () => {
        const bad: Uint8Array[] = [
            new Uint8Array([]),
            new Uint8Array([MsgType.Hello]),
            new Uint8Array([MsgType.Hello, 5, 65]), // short
            new Uint8Array([MsgType.Hello, 1, 0xff]), // bad UTF-8
            new Uint8Array([MsgType.Hello, 100, ...new Array(100).fill(65)]), // too long
            new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0]), // short
            new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0, 0x20]), // reserved high bits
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
        const snap = new Uint8Array(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() }, []));
        const lying = snap.slice();
        lying[64] = 5;
        expect(decodeSnapshot(lying)).toBeNull();
        const lyingMissiles = snap.slice();
        lyingMissiles[66] = 1;
        expect(decodeSnapshot(lyingMissiles)).toBeNull();
        const nan = snap.slice();
        new DataView(nan.buffer).setFloat32(31, NaN, true);
        expect(decodeSnapshot(nan)).toBeNull();
        const flags = snap.slice();
        flags[31 + 18] = 64; // an unknown flag bit
        expect(decodeSnapshot(flags)).toBeNull();
        const gear = (g: number) => {
            const b = snap.slice();
            b[31 + 28] = g;
            return decodeSnapshot(b);
        };
        // No laser, no laser with a thruster, a fifth bit: rejected. Three of each is the most there is.
        for (const g of [0, 4, 16 + 1]) expect(gear(g), `gear ${g}`).toBeNull();
        expect(gear(3 | (3 << 2))!.you).toMatchObject({ lasers: 3, thrusters: 3 });
        const kind = snap.slice();
        kind[16] = 3; // no such lock kind
        expect(decodeSnapshot(kind)).toBeNull();
        const threat = new Uint8Array(encodeSnapshot({ tick: 1, ackSeq: 1, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() }, [{ id: 1, ship: ship() }]));
        expect(decodeSnapshot(threat)).not.toBeNull();
        threat[66 + 2] = 3; // no such threat
        expect(decodeSnapshot(threat)).toBeNull();
        const linger = snap.slice();
        linger[31 + 27] = 31; // more linger than the rule ever gives
        expect(decodeSnapshot(linger)).toBeNull();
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

    it('round-trips Died and Leader, and rejects malformed ones', () => {
        const d = { id: 7, tick: 4_000_000_000, x: Math.fround(1234.5), y: Math.fround(0.1), killer: 65535, cause: DeathCause.Bolt };
        expect(decodeDied(encodeDied(d))).toEqual(d);
        // A rock's: killer and cause may be left out.
        expect(decodeDied(encodeDied({ id: 7, tick: 1, x: 1, y: 2 }))).toEqual({ id: 7, tick: 1, x: 1, y: 2, killer: 0, cause: DeathCause.Rock });
        expect(encodeDied(d).byteLength).toBe(18);
        const died = new Uint8Array(encodeDied(d));
        expect(decodeDied(died.slice(0, 17))).toBeNull();
        const cause = died.slice();
        cause[17] = 3;
        expect(decodeDied(cause)).toBeNull();
        const nan = died.slice();
        new DataView(nan.buffer).setFloat32(7, NaN, true);
        expect(decodeDied(nan)).toBeNull();
        expect(decodeLeader(encodeLeader(3, 'Ada'))).toEqual({ id: 3, name: 'Ada' });
        expect(decodeLeader(encodeLeader(0, ''))).toEqual({ id: 0, name: '' });
        expect(decodeLeader(encodeEnter(3, 'Ada'))).toBeNull();
        expect(decodeEnter(encodeLeader(3, 'Ada'))).toBeNull();
        expect(decodeDied(encodeLeave(1))).toBeNull();
    });

    it('round-trips Shot, RockBroken and Effect, and rejects malformed ones', () => {
        const shot = { shooter: 65535, aimKind: LockKind.Ship, aimId: 3, result: ShotResult.Rock, struck: 498, fireTick: 4_000_000_000, landTick: 4_000_000_015 };
        expect(decodeShot(encodeShot(shot))).toEqual(shot);
        expect(encodeShot(shot).byteLength).toBe(17);
        const bad = new Uint8Array(encodeShot(shot));
        for (const [at, value] of [[3, 0], [3, 3], [6, 3]]) {
            const b = bad.slice();
            b[at] = value; // no lock, no such lock kind, no such result
            expect(decodeShot(b)).toBeNull();
        }
        expect(decodeShot(encodeShot({ ...shot, landTick: shot.fireTick - 1 }))).toBeNull();
        expect(decodeShot(bad.slice(0, 16))).toBeNull();

        const breaks = [{ index: 0, tick: 1 }, { index: 499, tick: 4_000_000_000 }];
        expect(decodeRockBroken(encodeRockBroken(breaks))).toEqual(breaks);
        expect(decodeRockBroken(encodeRockBroken([]))).toEqual([]);
        expect(encodeRockBroken(breaks).byteLength).toBe(3 + 2 * 6);
        const lying = new Uint8Array(encodeRockBroken(breaks));
        lying[1] = 3;
        expect(decodeRockBroken(lying)).toBeNull();

        const e = { tick: 4_000_000_000, kind: EffectKind.Points, value: KILL_POINTS };
        expect(decodeEffect(encodeEffect(e))).toEqual(e);
        expect(encodeEffect(e).byteLength).toBe(8);
        const kind = new Uint8Array(encodeEffect(e));
        kind[5] = 0;
        expect(decodeEffect(kind)).toBeNull();
        kind[5] = 5;
        expect(decodeEffect(kind)).toBeNull();
        expect(decodeEffect(encodeShot(shot))).toBeNull();
    });

    it('round-trips MissileGone, and rejects malformed ones', () => {
        const g = { id: 65535, shooter: 65534, tick: 4_000_000_000, x: Math.fround(9999.5), y: Math.fround(0.1), why: MissileEnd.Ship, struck: 65534 };
        expect(decodeMissileGone(encodeMissileGone(g))).toEqual(g);
        const bad = new Uint8Array(encodeMissileGone(g));
        expect(decodeMissileGone(bad.slice(0, 19))).toBeNull();
        const why = bad.slice();
        why[17] = MissileEnd.Wall + 1;
        expect(decodeMissileGone(why)).toBeNull();
        const nan = bad.slice();
        new DataView(nan.buffer).setFloat32(13, NaN, true);
        expect(decodeMissileGone(nan)).toBeNull();
        expect(decodeMissileGone(encodeEffect({ tick: 1, kind: EffectKind.Points, value: 1 }))).toBeNull();
    });

    it('rejects a missile older than its life, or with a bad angle', () => {
        const header = { tick: 1000, ackSeq: 1, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship() };
        const m = { id: 1, shooter: 2, target: 3, x: 0, y: 0, angle: 0, born: 1000 - MISSILE_LIFE_TICKS };
        const ok = new Uint8Array(encodeSnapshot(header, [], undefined, [m]));
        expect(decodeSnapshot(ok)!.missiles).toEqual([m]);
        const old = ok.slice();
        old[68 + 16] = MISSILE_LIFE_TICKS + 1;
        expect(decodeSnapshot(old)).toBeNull();
        const angle = ok.slice();
        new DataView(angle.buffer).setUint16(68 + 14, 4096, true);
        expect(decodeSnapshot(angle)).toBeNull();
    });

    it('takes the fire bits in an input, and nothing above them', () => {
        expect(decodeInput(encodeInput(1, 1, INPUT_FIRE_LASER | INPUT_FIRE_MISSILE | INPUT_THRUST))!.bits).toBe(0x19);
        expect(decodeInput(encodeInput(1, 1, 0x20))).toBeNull();
    });
});
