/**
 * Binary WebSocket protocol. Every message is one binary frame; byte 0 is its type.
 * All numbers are little-endian. Ship floats are float32, which is lossless because
 * the sim keeps them float32 (see sim/ship.ts).
 *
 * Client -> server
 *   Hello     [0]=1  [1] u8 nameLen  [2..] UTF-8 name (nameLen <= MAX_NAME_BYTES)
 *   Input     [0]=2  [1] u32 seq  [5] u32 tick  [9] u8 bits  [10] u8 viewLag       11 bytes
 *   Rename    [0]=15 [1] u8 nameLen  [2..] UTF-8 name    a new name for the same ship (#109)
 *
 * Server -> client
 *   Welcome   [0]=3  [1] u8 protocol  [2] u16 you  [4] u32 tick  [8] f64 epochMs  [16] u32 seed   20 bytes
 *   Snapshot  [0]=4  [1] u32 tick  [5] u32 ackSeq  [9] i8 inputLead
 *                    [10] 3 x (u16 id, u32 score)  [28] u16 yourRank                  the top 3 (20 bytes)
 *                    [30] u8 lockKind  [31] u16 lockId  [33] u32 lockSince  [37] u32 laserReady
 *                    [41] u32 missileReady
 *                    [45] Ship you  [80] u16 count  [82] count x (u16 id, u8 threat, Ship)
 *                    then u16 missiles, missiles x Missile (17 bytes: u16 id, u16 shooter, u16 target,
 *                    f32 x, f32 y, u16 angle, u8 age)
 *   Enter     [0]=5  [1] u16 id  [3] u8 nameLen  [4..] UTF-8 name    a ship came into view
 *   Renamed   [0]=16 [1] u16 id  [3] u8 nameLen  [4..] UTF-8 name    a ship already in view has a new name
 *   Leave     [0]=6  [1] u16 id                                      3 bytes, a ship left it
 *   Died      [0]=7  [1] u16 id  [3] u32 tick  [7] f32 x  [11] f32 y  [15] u16 killer  [17] u8 cause   18 bytes
 *   Top       [0]=8  [1] u8 count (0..3)  [2..] count x (u16 id, u8 nameLen, UTF-8 name)   who is in the top 3
 *   Shot      [0]=9  [1] u16 shooter  [3] u8 aimKind  [4] u16 aimId  [6] u8 result  [7] u16 struck
 *                    [9] u32 fireTick  [13] u32 landTick                                          17 bytes
 *   RockBroken [0]=10 [1] u16 count  [3] count x (u16 index, u32 tick)
 *   Effect    [0]=11 [1] u32 tick  [5] u8 kind  [6] u16 value                                     8 bytes
 *   Drops     [0]=12 [1] u16 count  [3] count x (u16 id, u8 kind, f32 x, f32 y, u32 openTick, u32 expiryTick)
 *   DropTaken [0]=13 [1] u16 id  [3] u16 ship  [5] u32 tick                                       9 bytes
 *   MissileGone [0]=14 [1] u16 id  [3] u16 shooter  [5] u32 tick  [9] f32 x  [13] f32 y  [17] u8 why  [18] u16 struck   20 bytes
 *
 *   Ship (35 bytes)  f32 x, f32 y, f32 vx, f32 vy, u16 angle,
 *                    u8 flags (bit 0 = thrusting, bit 1 = alive, bit 2 = grace, bit 3 = shielded,
 *                              bit 4 = missile, bit 5 = bubble),
 *                    u32 respawnTick, u32 score,
 *                    u8 shieldLinger (ticks of shield left once the first thrust has come; 0 until then),
 *                    u8 gear (bits 0-1 lasers, bits 2-3 thrusters), u32 bubbleReadyTick,
 *                    u16 rammed (the rock the bubble stopped, #112; 0xffff none)
 *
 *   Missile (17 bytes)  u16 id, u16 shooter, u16 target, f32 x, f32 y, u16 angle, u8 age (tick - born)
 *
 * Welcome.protocol is PROTOCOL_VERSION, and stays at byte 1 in every version to come: a client
 * that meets another (or a Welcome it can't decode) is out of date and reloads the page.
 *
 * Snapshot.lock is your lock (sim/combat.ts): lockKind is LockKind (0 none, 1 a ship, 2 a
 * special rock), lockId the ship's id or the rock's index, lockSince the tick it began; it is
 * complete once tick - lockSince >= LOCK_TICKS. Each other ship's threat byte is Threat: 0,
 * 1 it is locking you, 2 it has locked you.
 *
 * Snapshot's first three rows are the top 3 by score, best first, each (u16 id, u32 score) with
 * the score at Snapshot.tick; id 0 is an empty row. Only ships with a score above 0 rank, and a
 * tie keeps the earlier order. yourRank is your 1-based place among ranked ships, 0 while your
 * score is 0. The server sends Top (the ids with their names, best first) to everyone whenever
 * the set of those ids changes (not their order), and once after Welcome, before any snapshot
 * that names them: a client never sees an id it has no name for, and the name never depends on
 * the ship being in view.
 *
 * Died is sent on the tick a ship dies, to that ship's player and to everyone who has it in
 * view: `tick` is the tick of the hit and (x, y) where it happened. `cause` is DeathCause (a rock,
 * a bolt, a missile) and `killer` the shooter's id (0 for a rock). A bolt lands after its shooter
 * leaves, so `killer` may name a ship no longer in the world.
 *
 * Shot is one laser bolt (#76), decided on fireTick and landing on landTick (fireTick +
 * TELEGRAPH_TICKS), sent at once to the shooter, the ship aimed at, and everyone who has either in
 * view. aimKind and aimId are the lock it was fired on (LockKind, ship id or rock index). result is
 * ShotResult: Wide (it misses, struck 0), Ship (struck is the ship's id) or Rock (struck is the
 * index of the rock that took it, which breaks on landTick).
 *
 * RockBroken tells everyone which rocks break on which tick (sim/asteroids.ts breakRock), as soon
 * as the break is decided; once after Welcome it lists every rock still gone or about to break.
 *
 * Effect is something landing on your own ship on `tick` (sim/effects.ts), sent only to you,
 * before that tick: a kill's points, an upgrade. A bolt on you comes as a Shot, not an Effect.
 *
 * Drops (#77) announces drops to everyone: one when it is decided, and after Welcome the list of those
 * still there (the open ones and the ones not open yet). A drop can be taken from `openTick` until
 * `expiryTick`; kind is DropKind. It is announced before its openTick, so a client has it before its
 * own prediction reaches that tick. DropTaken says who took drop `id` on `tick`: the drop is gone for
 * everyone, and the upgrade it was lands on that ship 15 ticks later (an Effect, to that player).
 *
 * Snapshot.laserReady is the tick your laser can fire again (at or before Snapshot.tick: ready), and
 * missileReady your missile's, if you have the launcher.
 *
 * Snapshot.missiles are the missiles (#79, sim/missile.ts) within VIEW_RADIUS of you, as they are after
 * Snapshot.tick's step. A missile's `target` is the ship it chases (0: none, it flies straight on).
 * MissileGone says one ended on `tick` at (x, y), and why (MissileEnd): it expired, hit ship `struck`
 * (which dies on the next tick), hit rock `struck` (which breaks TELEGRAPH_TICKS later: a RockBroken
 * says so), or left the walls. It goes to everyone whose last snapshot had the missile.
 *
 * Snapshot.tick is the tick whose step produced `you`. Snapshot.ackSeq is the seq of
 * the last input the server applied for you. Snapshot.inputLead is how many ticks
 * early your inputs arrived since the previous snapshot (the smallest, so the worst
 * case); 0 or less means they arrived too late and were dropped, and NO_INPUT_LEAD
 * (127) means none arrived.
 *
 * A snapshot carries only the ships within VIEW_RADIUS of you. The server sends Enter
 * (with the ship's name, once) before the first snapshot that holds the ship, and Leave
 * after the last one, on the same ordered socket, so a client never sees an id it was
 * not introduced to.
 *
 * Decoders never throw: anything malformed (wrong type, wrong length, bad UTF-8,
 * reserved input bits, non-finite floats) gives null.
 */
import type { ShipState } from '../sim/ship';
import { INPUT_MASK, MAX_LASERS, MAX_THRUSTERS } from '../sim/ship';
import { SHIELD_LINGER_TICKS } from '../sim/collide';
import { LockKind, Threat, type LockView } from '../sim/combat';
import { DeathCause, EffectKind, type Effect } from '../sim/effects';
import { MISSILE_LIFE_TICKS, MissileEnd, type MissileState } from '../sim/missile';
import { DropKind, type Drop } from '../sim/drops';

/**
 * Bumped by every change to the wire. A tab left open across a deploy meets a new one in the
 * Welcome and reloads, rather than reconnecting forever with frames it can't read.
 * 1: before #74 (no byte for it). 2: the lock (#74). 3: the laser (#76). 4: the top 3 (#83). 5: drops (#77).
 * 6: view lag on Input (#88). 7: missiles (#79). 8: the bubble is down 5 s, not 3 (#101). 9: Rename and Renamed (#109).
 * 10: a ship's `rammed` rock (#112).
 */
export const PROTOCOL_VERSION = 10;

export const MsgType = {
    Hello: 1,
    Input: 2,
    Welcome: 3,
    Snapshot: 4,
    Enter: 5,
    Leave: 6,
    Died: 7,
    Top: 8,
    Shot: 9,
    RockBroken: 10,
    Effect: 11,
    Drops: 12,
    DropTaken: 13,
    MissileGone: 14,
    Rename: 15,
    Renamed: 16,
} as const;
export type MsgType = (typeof MsgType)[keyof typeof MsgType];

/** Names are capped at 16 code points by the server; 64 bytes covers 16 four-byte ones. */
export const MAX_NAME_BYTES = 64;
/** No client message is longer than this; the server drops longer frames unread. */
export const MAX_CLIENT_MESSAGE_BYTES = 2 + MAX_NAME_BYTES;

/** Snapshot.inputLead when no input arrived since the previous snapshot. */
export const NO_INPUT_LEAD = 127;

export const INPUT_BYTES = 11;
export const WELCOME_BYTES = 20;
export const SHIP_BYTES = 35;
/** `rammed` on the wire when there is none. */
const NO_ROCK = 0xffff;
export const DIED_BYTES = 18;
export const SHOT_BYTES = 17;
export const EFFECT_BYTES = 8;
export const DROP_BYTES = 19;
export const DROP_TAKEN_BYTES = 9;
/** The top 3: three rows of (u16 id, u32 score), then u16 yourRank. */
export const TOP_ROWS = 3;
const TOP_AT = 10;
const TOP_ROW_BYTES = 6;
const RANK_AT = TOP_AT + TOP_ROWS * TOP_ROW_BYTES;
const LOCK_AT = RANK_AT + 2;
export const MISSILE_BYTES = 17;
export const MISSILE_GONE_BYTES = 20;
const LASER_READY_AT = LOCK_AT + 7;
const MISSILE_READY_AT = LASER_READY_AT + 4;
const YOU_AT = MISSILE_READY_AT + 4;
const COUNT_AT = YOU_AT + SHIP_BYTES;
const SNAPSHOT_HEADER = COUNT_AT + 2;
/** Per other ship: u16 id, u8 threat, Ship. */
const OTHER_BYTES = 3 + SHIP_BYTES;
const MAX_LOCK_KIND = LockKind.Rock;
const MAX_THREAT = Threat.Locked;

export interface Hello { name: string }
/** A ship that is already in view has a new name; `Rename` (client to server) carries just the name. */
export interface Rename { name: string }
export interface Renamed { id: number; name: string }
/**
 * `viewLag`: how many ticks behind its predicted tick the client draws other ships, rounded (any
 * u8; the server clamps it to VIEW_LAG_MAX). The server tests lock targets that far back (#88).
 */
export interface Input { seq: number; tick: number; bits: number; viewLag: number }
export interface Welcome { you: number; tick: number; epochMs: number; seed: number }
export interface Enter { id: number; name: string }
export interface Leave { id: number }
export interface Died {
    id: number; tick: number; x: number; y: number;
    /** The shooter's id, even one that has since left; 0 for a rock (or when left out). */
    killer?: number;
    /** DeathCause; Rock when left out. */
    cause?: DeathCause;
}

/** What became of a bolt. On the wire as a u8. */
export const ShotResult = { Wide: 0, Ship: 1, Rock: 2 } as const;
export type ShotResult = (typeof ShotResult)[keyof typeof ShotResult];

export interface Shot {
    shooter: number;
    aimKind: LockKind;
    aimId: number;
    result: ShotResult;
    /** The ship's id (result Ship), the rock's index (Rock), or 0 (Wide). */
    struck: number;
    fireTick: number;
    landTick: number;
}

/** One rock breaking on `tick` (sim/asteroids.ts breakRock). */
export interface RockBreak { index: number; tick: number }

/** Drop `id` was taken by ship `ship` on `tick`. */
export interface DropTaken { id: number; ship: number; tick: number }

/** An Effect landing on your own ship on `tick`. */
export interface EffectAt extends Effect { tick: number }
/** The ships in the top 3, best first, with their names (the Top message). */
export interface Top { entries: { id: number; name: string }[] }
/** One row of a snapshot's top 3. */
export interface TopRow { id: number; score: number }
export interface OtherShip {
    id: number;
    ship: ShipState;
    /** Whether this ship is locking you. Encoded as Threat.None when left out. */
    threat?: Threat;
}
export interface Snapshot {
    tick: number;
    ackSeq: number;
    inputLead: number;
    /** The top 3 by score, best first; only the rows that are not empty. */
    top: TopRow[];
    /** Your 1-based place among ships with a score, or 0 while your score is 0. */
    yourRank: number;
    /** Your lock. */
    lock: LockView;
    /** The tick your laser is ready again (at or before `tick`: ready now). */
    laserReady: number;
    /** The tick your missile is ready again (at or before `tick`: ready, if you have the launcher). */
    missileReady: number;
    you: ShipState;
    others: OtherShip[];
    /** The missiles in view, after this tick's step. */
    missiles: MissileState[];
}

/** A missile ended (#79). */
export interface MissileGone {
    id: number;
    shooter: number;
    tick: number;
    x: number;
    y: number;
    why: MissileEnd;
    /** The ship's id (why Ship) or the rock's index (why Rock); else 0. */
    struck: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function view(data: ArrayBuffer | ArrayBufferView): DataView {
    return ArrayBuffer.isView(data)
        ? new DataView(data.buffer, data.byteOffset, data.byteLength)
        : new DataView(data);
}

/** The message type of a frame, or null if it is empty. */
export function messageType(data: ArrayBuffer | ArrayBufferView): number | null {
    const v = view(data);
    return v.byteLength > 0 ? v.getUint8(0) : null;
}

// --- Hello ---

/** `name` as UTF-8, cut on a code point boundary to MAX_NAME_BYTES so the frame stays valid. */
function nameBytes(name: string): Uint8Array {
    const bytes = encoder.encode(name);
    if (bytes.length <= MAX_NAME_BYTES) return bytes;
    let end = MAX_NAME_BYTES;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end);
}

export function encodeHello(name: string): ArrayBuffer {
    const bytes = nameBytes(name);
    const out = new Uint8Array(2 + bytes.length);
    out[0] = MsgType.Hello;
    out[1] = bytes.length;
    out.set(bytes, 2);
    return out.buffer;
}

export function decodeHello(data: ArrayBuffer | ArrayBufferView): Hello | null {
    const v = view(data);
    if (v.byteLength < 2 || v.getUint8(0) !== MsgType.Hello) return null;
    const len = v.getUint8(1);
    if (len > MAX_NAME_BYTES || v.byteLength !== 2 + len) return null;
    try {
        return { name: decoder.decode(new Uint8Array(v.buffer, v.byteOffset + 2, len)) };
    } catch {
        return null;
    }
}

// --- Rename ---

/** The same bytes as Hello's but its own type: the ship you already have gets a new name. */
export function encodeRename(name: string): ArrayBuffer {
    const out = new Uint8Array(encodeHello(name));
    out[0] = MsgType.Rename;
    return out.buffer;
}

export function decodeRename(data: ArrayBuffer | ArrayBufferView): Rename | null {
    const v = view(data);
    if (v.byteLength < 2 || v.getUint8(0) !== MsgType.Rename) return null;
    const bytes = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    bytes[0] = MsgType.Hello;
    return decodeHello(bytes);
}

// --- Input ---

/** `viewLag` is clamped to a u8 here (see Input); 0 for a sender that draws nobody (a bot, a test). */
export function encodeInput(seq: number, tick: number, bits: number, viewLag = 0): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(INPUT_BYTES));
    v.setUint8(0, MsgType.Input);
    v.setUint32(1, seq, true);
    v.setUint32(5, tick, true);
    v.setUint8(9, bits);
    v.setUint8(10, Math.max(0, Math.min(255, Math.round(viewLag) || 0)));
    return v.buffer;
}

export function decodeInput(data: ArrayBuffer | ArrayBufferView): Input | null {
    const v = view(data);
    if (v.byteLength !== INPUT_BYTES || v.getUint8(0) !== MsgType.Input) return null;
    const bits = v.getUint8(9);
    if (bits & ~INPUT_MASK) return null;
    return { seq: v.getUint32(1, true), tick: v.getUint32(5, true), bits, viewLag: v.getUint8(10) };
}

// --- Welcome ---

export function encodeWelcome(w: Welcome): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(WELCOME_BYTES));
    v.setUint8(0, MsgType.Welcome);
    v.setUint8(1, PROTOCOL_VERSION);
    v.setUint16(2, w.you, true);
    v.setUint32(4, w.tick, true);
    v.setFloat64(8, w.epochMs, true);
    v.setUint32(16, w.seed, true);
    return v.buffer;
}

/** The protocol a Welcome frame says it speaks (whatever its version's layout), or null if it isn't one. */
export function welcomeProtocol(data: ArrayBuffer | ArrayBufferView): number | null {
    const v = view(data);
    return v.byteLength >= 2 && v.getUint8(0) === MsgType.Welcome ? v.getUint8(1) : null;
}

export function decodeWelcome(data: ArrayBuffer | ArrayBufferView): Welcome | null {
    const v = view(data);
    if (v.byteLength !== WELCOME_BYTES || welcomeProtocol(v) !== PROTOCOL_VERSION) return null;
    const epochMs = v.getFloat64(8, true);
    if (!Number.isFinite(epochMs)) return null;
    return { you: v.getUint16(2, true), tick: v.getUint32(4, true), epochMs, seed: v.getUint32(16, true) };
}

// --- Ship ---

function writeShip(v: DataView, at: number, s: ShipState): void {
    v.setFloat32(at, s.x, true);
    v.setFloat32(at + 4, s.y, true);
    v.setFloat32(at + 8, s.vx, true);
    v.setFloat32(at + 12, s.vy, true);
    v.setUint16(at + 16, s.angle, true);
    v.setUint8(at + 18, (s.thrusting ? 1 : 0) | (s.alive ? 2 : 0) | (s.grace ? 4 : 0) | (s.shielded ? 8 : 0)
        | (s.missile ? 16 : 0) | (s.bubble ? 32 : 0));
    v.setUint32(at + 19, s.respawnTick, true);
    v.setUint32(at + 23, s.score, true);
    v.setUint8(at + 27, s.shieldLinger);
    v.setUint8(at + 28, s.lasers | (s.thrusters << 2));
    v.setUint32(at + 29, s.bubbleReadyTick, true);
    v.setUint16(at + 33, s.rammed < 0 ? NO_ROCK : s.rammed, true);
}

function readShip(v: DataView, at: number): ShipState | null {
    const x = v.getFloat32(at, true);
    const y = v.getFloat32(at + 4, true);
    const vx = v.getFloat32(at + 8, true);
    const vy = v.getFloat32(at + 12, true);
    const angle = v.getUint16(at + 16, true);
    const flags = v.getUint8(at + 18);
    const shieldLinger = v.getUint8(at + 27);
    const gear = v.getUint8(at + 28);
    const rammed = v.getUint16(at + 33, true);
    const lasers = gear & 3;
    const thrusters = (gear >> 2) & 3;
    if (!Number.isFinite(x + y + vx + vy) || angle >= 4096 || flags > 63 || shieldLinger > SHIELD_LINGER_TICKS) return null;
    if (gear > 15 || lasers < 1 || lasers > MAX_LASERS || thrusters > MAX_THRUSTERS) return null;
    return {
        x, y, vx, vy, angle,
        thrusting: (flags & 1) !== 0, alive: (flags & 2) !== 0, grace: (flags & 4) !== 0, shielded: (flags & 8) !== 0,
        respawnTick: v.getUint32(at + 19, true), score: v.getUint32(at + 23, true), shieldLinger,
        lasers, thrusters, missile: (flags & 16) !== 0, bubble: (flags & 32) !== 0, bubbleReadyTick: v.getUint32(at + 29, true),
        rammed: rammed === NO_ROCK ? -1 : rammed,
    };
}

// --- Snapshot ---

/** A snapshot's size with `otherCount` other ships and `missileCount` missiles. */
export function snapshotBytes(otherCount: number, missileCount = 0): number {
    return SNAPSHOT_HEADER + otherCount * OTHER_BYTES + 2 + missileCount * MISSILE_BYTES;
}

/**
 * Encode a snapshot. Pass `into` (at least snapshotBytes(others.length) long) to reuse
 * a buffer; the returned view covers just the message.
 */
export function encodeSnapshot(
    s: {
        tick: number; ackSeq: number; inputLead: number; top: ReadonlyArray<TopRow>; yourRank: number; lock: LockView;
        laserReady: number; missileReady?: number; you: ShipState;
    },
    others: ReadonlyArray<OtherShip>,
    into?: ArrayBuffer,
    missiles: ReadonlyArray<MissileState> = [],
): Uint8Array {
    const size = snapshotBytes(others.length, missiles.length);
    const buf = into && into.byteLength >= size ? into : new ArrayBuffer(size);
    const v = new DataView(buf, 0, size);
    v.setUint8(0, MsgType.Snapshot);
    v.setUint32(1, s.tick, true);
    v.setUint32(5, s.ackSeq, true);
    // Real leads clamp to [-128, 126] so they can never read as NO_INPUT_LEAD (127).
    v.setInt8(9, s.inputLead === NO_INPUT_LEAD ? NO_INPUT_LEAD : Math.max(-128, Math.min(NO_INPUT_LEAD - 1, s.inputLead)));
    for (let i = 0; i < TOP_ROWS; i++) {
        const row = s.top[i];
        v.setUint16(TOP_AT + i * TOP_ROW_BYTES, row ? row.id : 0, true);
        v.setUint32(TOP_AT + i * TOP_ROW_BYTES + 2, row ? row.score : 0, true);
    }
    v.setUint16(RANK_AT, s.yourRank, true);
    v.setUint8(LOCK_AT, s.lock.kind);
    v.setUint16(LOCK_AT + 1, s.lock.id, true);
    v.setUint32(LOCK_AT + 3, s.lock.since, true);
    v.setUint32(LASER_READY_AT, s.laserReady, true);
    v.setUint32(MISSILE_READY_AT, s.missileReady ?? 0, true);
    writeShip(v, YOU_AT, s.you);
    v.setUint16(COUNT_AT, others.length, true);
    let at = SNAPSHOT_HEADER;
    for (const o of others) {
        v.setUint16(at, o.id, true);
        v.setUint8(at + 2, o.threat ?? Threat.None);
        writeShip(v, at + 3, o.ship);
        at += OTHER_BYTES;
    }
    v.setUint16(at, missiles.length, true);
    at += 2;
    for (const m of missiles) {
        v.setUint16(at, m.id, true);
        v.setUint16(at + 2, m.shooter, true);
        v.setUint16(at + 4, m.target, true);
        v.setFloat32(at + 6, m.x, true);
        v.setFloat32(at + 10, m.y, true);
        v.setUint16(at + 14, m.angle, true);
        v.setUint8(at + 16, Math.max(0, Math.min(255, s.tick - m.born)));
        at += MISSILE_BYTES;
    }
    return new Uint8Array(buf, 0, size);
}

export function decodeSnapshot(data: ArrayBuffer | ArrayBufferView): Snapshot | null {
    const v = view(data);
    if (v.byteLength < SNAPSHOT_HEADER || v.getUint8(0) !== MsgType.Snapshot) return null;
    const count = v.getUint16(COUNT_AT, true);
    const missilesAt = SNAPSHOT_HEADER + count * OTHER_BYTES;
    if (v.byteLength < missilesAt + 2) return null;
    const missileCount = v.getUint16(missilesAt, true);
    if (v.byteLength !== snapshotBytes(count, missileCount)) return null;
    const tick = v.getUint32(1, true);
    const kind = v.getUint8(LOCK_AT);
    if (kind > MAX_LOCK_KIND) return null;
    const lock: LockView = { kind: kind as LockKind, id: v.getUint16(LOCK_AT + 1, true), since: v.getUint32(LOCK_AT + 3, true) };
    const you = readShip(v, YOU_AT);
    if (!you) return null;
    const top: TopRow[] = [];
    for (let i = 0; i < TOP_ROWS; i++) {
        const id = v.getUint16(TOP_AT + i * TOP_ROW_BYTES, true);
        if (id !== 0) top.push({ id, score: v.getUint32(TOP_AT + i * TOP_ROW_BYTES + 2, true) });
    }
    const others: OtherShip[] = [];
    let at = SNAPSHOT_HEADER;
    for (let i = 0; i < count; i++) {
        const threat = v.getUint8(at + 2);
        const ship = readShip(v, at + 3);
        if (!ship || threat > MAX_THREAT) return null;
        others.push({ id: v.getUint16(at, true), threat: threat as Threat, ship });
        at += OTHER_BYTES;
    }
    const missiles: MissileState[] = [];
    at += 2;
    for (let i = 0; i < missileCount; i++) {
        const x = v.getFloat32(at + 6, true);
        const y = v.getFloat32(at + 10, true);
        const angle = v.getUint16(at + 14, true);
        const age = v.getUint8(at + 16);
        if (!Number.isFinite(x + y) || angle >= 4096 || age > MISSILE_LIFE_TICKS) return null;
        missiles.push({
            id: v.getUint16(at, true), shooter: v.getUint16(at + 2, true), target: v.getUint16(at + 4, true), x, y, angle, born: tick - age,
        });
        at += MISSILE_BYTES;
    }
    return {
        tick, ackSeq: v.getUint32(5, true), inputLead: v.getInt8(9),
        top, yourRank: v.getUint16(RANK_AT, true), lock,
        laserReady: v.getUint32(LASER_READY_AT, true), missileReady: v.getUint32(MISSILE_READY_AT, true), you, others, missiles,
    };
}

// --- Enter / Leave ---

export function encodeEnter(id: number, name: string): ArrayBuffer {
    return encodeIdName(MsgType.Enter, id, name);
}

export function decodeEnter(data: ArrayBuffer | ArrayBufferView): Enter | null {
    return decodeIdName(MsgType.Enter, data);
}

function encodeIdName(type: MsgType, id: number, name: string): ArrayBuffer {
    const bytes = nameBytes(name);
    const out = new Uint8Array(4 + bytes.length);
    const v = new DataView(out.buffer);
    v.setUint8(0, type);
    v.setUint16(1, id, true);
    v.setUint8(3, bytes.length);
    out.set(bytes, 4);
    return out.buffer;
}

function decodeIdName(type: MsgType, data: ArrayBuffer | ArrayBufferView): { id: number; name: string } | null {
    const v = view(data);
    if (v.byteLength < 4 || v.getUint8(0) !== type) return null;
    const len = v.getUint8(3);
    if (len > MAX_NAME_BYTES || v.byteLength !== 4 + len) return null;
    try {
        return { id: v.getUint16(1, true), name: decoder.decode(new Uint8Array(v.buffer, v.byteOffset + 4, len)) };
    } catch {
        return null;
    }
}

export function encodeRenamed(id: number, name: string): ArrayBuffer {
    return encodeIdName(MsgType.Renamed, id, name);
}

export function decodeRenamed(data: ArrayBuffer | ArrayBufferView): Renamed | null {
    return decodeIdName(MsgType.Renamed, data);
}

export const LEAVE_BYTES = 3;

export function encodeLeave(id: number): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(LEAVE_BYTES));
    v.setUint8(0, MsgType.Leave);
    v.setUint16(1, id, true);
    return v.buffer;
}

export function decodeLeave(data: ArrayBuffer | ArrayBufferView): Leave | null {
    const v = view(data);
    if (v.byteLength !== LEAVE_BYTES || v.getUint8(0) !== MsgType.Leave) return null;
    return { id: v.getUint16(1, true) };
}

// --- Died / Top ---

export function encodeDied(d: Died): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(DIED_BYTES));
    v.setUint8(0, MsgType.Died);
    v.setUint16(1, d.id, true);
    v.setUint32(3, d.tick, true);
    v.setFloat32(7, d.x, true);
    v.setFloat32(11, d.y, true);
    v.setUint16(15, d.killer ?? 0, true);
    v.setUint8(17, d.cause ?? DeathCause.Rock);
    return v.buffer;
}

export function decodeDied(data: ArrayBuffer | ArrayBufferView): Died | null {
    const v = view(data);
    if (v.byteLength !== DIED_BYTES || v.getUint8(0) !== MsgType.Died) return null;
    const x = v.getFloat32(7, true);
    const y = v.getFloat32(11, true);
    const cause = v.getUint8(17);
    if (!Number.isFinite(x + y) || cause > DeathCause.Missile) return null;
    return { id: v.getUint16(1, true), tick: v.getUint32(3, true), x, y, killer: v.getUint16(15, true), cause: cause as DeathCause };
}

/** Who is in the top 3, best first (at most TOP_ROWS entries; any more are left off). */
export function encodeTop(entries: ReadonlyArray<{ id: number; name: string }>): ArrayBuffer {
    const list = entries.slice(0, TOP_ROWS).map((e) => ({ id: e.id, bytes: nameBytes(e.name) }));
    let size = 2;
    for (const e of list) size += 3 + e.bytes.length;
    const out = new Uint8Array(size);
    const v = new DataView(out.buffer);
    v.setUint8(0, MsgType.Top);
    v.setUint8(1, list.length);
    let at = 2;
    for (const e of list) {
        v.setUint16(at, e.id, true);
        v.setUint8(at + 2, e.bytes.length);
        out.set(e.bytes, at + 3);
        at += 3 + e.bytes.length;
    }
    return out.buffer;
}

export function decodeTop(data: ArrayBuffer | ArrayBufferView): Top | null {
    const v = view(data);
    if (v.byteLength < 2 || v.getUint8(0) !== MsgType.Top) return null;
    const count = v.getUint8(1);
    if (count > TOP_ROWS) return null;
    const entries: Top['entries'] = [];
    let at = 2;
    for (let i = 0; i < count; i++) {
        if (at + 3 > v.byteLength) return null;
        const len = v.getUint8(at + 2);
        if (len > MAX_NAME_BYTES || at + 3 + len > v.byteLength) return null;
        try {
            entries.push({ id: v.getUint16(at, true), name: decoder.decode(new Uint8Array(v.buffer, v.byteOffset + at + 3, len)) });
        } catch {
            return null;
        }
        at += 3 + len;
    }
    return at === v.byteLength ? { entries } : null;
}

// --- Shot / RockBroken / Effect ---

export function encodeShot(s: Shot): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(SHOT_BYTES));
    v.setUint8(0, MsgType.Shot);
    v.setUint16(1, s.shooter, true);
    v.setUint8(3, s.aimKind);
    v.setUint16(4, s.aimId, true);
    v.setUint8(6, s.result);
    v.setUint16(7, s.struck, true);
    v.setUint32(9, s.fireTick, true);
    v.setUint32(13, s.landTick, true);
    return v.buffer;
}

export function decodeShot(data: ArrayBuffer | ArrayBufferView): Shot | null {
    const v = view(data);
    if (v.byteLength !== SHOT_BYTES || v.getUint8(0) !== MsgType.Shot) return null;
    const aimKind = v.getUint8(3);
    const result = v.getUint8(6);
    const fireTick = v.getUint32(9, true);
    const landTick = v.getUint32(13, true);
    if (aimKind === LockKind.None || aimKind > MAX_LOCK_KIND || result > ShotResult.Rock || landTick < fireTick) return null;
    return {
        shooter: v.getUint16(1, true), aimKind: aimKind as LockKind, aimId: v.getUint16(4, true),
        result: result as ShotResult, struck: v.getUint16(7, true), fireTick, landTick,
    };
}

const BREAK_BYTES = 6;

export function encodeRockBroken(breaks: ReadonlyArray<RockBreak>): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(3 + breaks.length * BREAK_BYTES));
    v.setUint8(0, MsgType.RockBroken);
    v.setUint16(1, breaks.length, true);
    let at = 3;
    for (const b of breaks) {
        v.setUint16(at, b.index, true);
        v.setUint32(at + 2, b.tick, true);
        at += BREAK_BYTES;
    }
    return v.buffer;
}

export function decodeRockBroken(data: ArrayBuffer | ArrayBufferView): RockBreak[] | null {
    const v = view(data);
    if (v.byteLength < 3 || v.getUint8(0) !== MsgType.RockBroken) return null;
    const count = v.getUint16(1, true);
    if (v.byteLength !== 3 + count * BREAK_BYTES) return null;
    const out: RockBreak[] = [];
    for (let i = 0, at = 3; i < count; i++, at += BREAK_BYTES) out.push({ index: v.getUint16(at, true), tick: v.getUint32(at + 2, true) });
    return out;
}

export function encodeEffect(e: EffectAt): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(EFFECT_BYTES));
    v.setUint8(0, MsgType.Effect);
    v.setUint32(1, e.tick, true);
    v.setUint8(5, e.kind);
    v.setUint16(6, e.value, true);
    return v.buffer;
}

export function decodeEffect(data: ArrayBuffer | ArrayBufferView): EffectAt | null {
    const v = view(data);
    if (v.byteLength !== EFFECT_BYTES || v.getUint8(0) !== MsgType.Effect) return null;
    const kind = v.getUint8(5);
    if (kind < EffectKind.Bolt || kind > EffectKind.Upgrade) return null;
    return { tick: v.getUint32(1, true), kind: kind as EffectKind, value: v.getUint16(6, true) };
}

export function encodeMissileGone(g: MissileGone): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(MISSILE_GONE_BYTES));
    v.setUint8(0, MsgType.MissileGone);
    v.setUint16(1, g.id, true);
    v.setUint16(3, g.shooter, true);
    v.setUint32(5, g.tick, true);
    v.setFloat32(9, g.x, true);
    v.setFloat32(13, g.y, true);
    v.setUint8(17, g.why);
    v.setUint16(18, g.struck, true);
    return v.buffer;
}

export function decodeMissileGone(data: ArrayBuffer | ArrayBufferView): MissileGone | null {
    const v = view(data);
    if (v.byteLength !== MISSILE_GONE_BYTES || v.getUint8(0) !== MsgType.MissileGone) return null;
    const x = v.getFloat32(9, true);
    const y = v.getFloat32(13, true);
    const why = v.getUint8(17);
    if (!Number.isFinite(x + y) || why > MissileEnd.Wall) return null;
    return {
        id: v.getUint16(1, true), shooter: v.getUint16(3, true), tick: v.getUint32(5, true), x, y, why: why as MissileEnd,
        struck: v.getUint16(18, true),
    };
}

// --- Drops / DropTaken ---

export function encodeDrops(drops: ReadonlyArray<Drop>): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(3 + drops.length * DROP_BYTES));
    v.setUint8(0, MsgType.Drops);
    v.setUint16(1, drops.length, true);
    let at = 3;
    for (const d of drops) {
        v.setUint16(at, d.id, true);
        v.setUint8(at + 2, d.kind);
        v.setFloat32(at + 3, d.x, true);
        v.setFloat32(at + 7, d.y, true);
        v.setUint32(at + 11, d.openTick, true);
        v.setUint32(at + 15, d.expiryTick, true);
        at += DROP_BYTES;
    }
    return v.buffer;
}

export function decodeDrops(data: ArrayBuffer | ArrayBufferView): Drop[] | null {
    const v = view(data);
    if (v.byteLength < 3 || v.getUint8(0) !== MsgType.Drops) return null;
    const count = v.getUint16(1, true);
    if (v.byteLength !== 3 + count * DROP_BYTES) return null;
    const out: Drop[] = [];
    for (let i = 0, at = 3; i < count; i++, at += DROP_BYTES) {
        const kind = v.getUint8(at + 2);
        const x = v.getFloat32(at + 3, true);
        const y = v.getFloat32(at + 7, true);
        const openTick = v.getUint32(at + 11, true);
        const expiryTick = v.getUint32(at + 15, true);
        if (kind < DropKind.Laser || kind > DropKind.Missile || !Number.isFinite(x + y) || expiryTick < openTick) return null;
        out.push({ id: v.getUint16(at, true), kind: kind as DropKind, x, y, openTick, expiryTick });
    }
    return out;
}

export function encodeDropTaken(d: DropTaken): ArrayBuffer {
    const v = new DataView(new ArrayBuffer(DROP_TAKEN_BYTES));
    v.setUint8(0, MsgType.DropTaken);
    v.setUint16(1, d.id, true);
    v.setUint16(3, d.ship, true);
    v.setUint32(5, d.tick, true);
    return v.buffer;
}

export function decodeDropTaken(data: ArrayBuffer | ArrayBufferView): DropTaken | null {
    const v = view(data);
    if (v.byteLength !== DROP_TAKEN_BYTES || v.getUint8(0) !== MsgType.DropTaken) return null;
    return { id: v.getUint16(1, true), ship: v.getUint16(3, true), tick: v.getUint32(5, true) };
}
