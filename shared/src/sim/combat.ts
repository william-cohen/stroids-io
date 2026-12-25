/**
 * Combat rules every side shares: the lock's numbers and geometry, which rocks are special, and the
 * laser's numbers and odds (#76).
 *
 * The lock itself is the server's alone (worker/src/Combat.ts): the client never predicts it,
 * it only draws what the snapshot says. So nothing here has to be bit-exact, but it sticks to
 * the sim's math anyway (the trig table, `+ - * /`), so the client can ask the same questions
 * for drawing and the HUD.
 */
import { GAME_SIZE } from '../constants';
import { asteroidsNear, rockTaken, type NearIndex } from './asteroids';
import { TELEGRAPH_TICKS } from './effects';
import { ANGLE_UNITS, cosA, sinA } from './trig';

/** Holding a target this long (2 s) locks it. */
export const LOCK_TICKS = 60;
/** Farthest a target can be locked from, centre to centre. */
export const LOCK_RANGE = 600;
/** Half the lock's arc: 30° either side of the nose (60° in all), in binary angle units. */
export const LOCK_ARC = Math.round(ANGLE_UNITS / 12);
/**
 * A target that leaves the arc or range keeps the lock this long (0.2 s) before it is lost. The
 * server tests it where the shooter's screen drew it (VIEW_LAG_MAX), so this covers only the
 * wobble left: the picture's sub-tick pose, and the lag's rounding and smoothing. It was 10 before
 * #88, when it also had to cover the picture being 100 to 200 ms old: measured on #92, 6 leaves
 * at most 0.31 unfair losses per 5 min of chasing at any lag to 300 ms. Kept short because one
 * hit kills, so a dodge that worked should count quickly. Dead, gone or protected loses it at once.
 */
export const LOCK_GRACE_TICKS = 6;
/**
 * The server tests a ship target where the shooter's screen drew it: this many ticks back at
 * most (0.5 s), whatever view lag the client reports (#88). So a client that lies gains at most
 * half a second of the past.
 */
export const VIEW_LAG_MAX = 15;

/** What a lock is on. On the wire as a u8. */
export const LockKind = { None: 0, Ship: 1, Rock: 2 } as const;
export type LockKind = (typeof LockKind)[keyof typeof LockKind];

/** Whether another ship is locking you (on the wire as a u8 per other ship in a snapshot). */
export const Threat = { None: 0, Locking: 1, Locked: 2 } as const;
export type Threat = (typeof Threat)[keyof typeof Threat];

/** A lock as the snapshot carries it: `id` is a ship id or a rock index, `since` the tick it began. */
export interface LockView {
    kind: LockKind;
    id: number;
    since: number;
}

export const NO_LOCK: Readonly<LockView> = Object.freeze({ kind: LockKind.None, id: 0, since: 0 });

/** Whether a lock that began on `since` is complete at `tick`. */
export function isLocked(since: number, tick: number): boolean {
    return tick - since >= LOCK_TICKS;
}

/**
 * Special rocks glow and leave a drop when broken. A pure function of the index, like the rest
 * of the field: every sixth, so all are the smallest size (`i % 3 === 0`), 84 of 500.
 */
export function isSpecial(i: number): boolean {
    return i % 6 === 0;
}

/** Whether (x, y) is inside the walls, where ships fly. Only rocks in there can be locked. */
export function insideWalls(x: number, y: number): boolean {
    return x >= 0 && x <= GAME_SIZE && y >= 0 && y <= GAME_SIZE;
}

const COS_ARC = cosA(LOCK_ARC);
const COS_ARC2 = COS_ARC * COS_ARC;
const RANGE2 = LOCK_RANGE * LOCK_RANGE;

/** Anything with a position and a nose. */
export interface Nosed { x: number; y: number; angle: number }

/**
 * Whether (x, y) is within LOCK_ARC of `ship`'s nose: the dot product of the nose with the
 * direction to it, against the arc's cosine (squared, so there is no square root). A point
 * on the ship itself is in no arc.
 */
export function inArc(ship: Nosed, x: number, y: number): boolean {
    const dx = x - ship.x;
    const dy = y - ship.y;
    const dot = dx * cosA(ship.angle) + dy * sinA(ship.angle);
    return dot > 0 && dot * dot >= COS_ARC2 * (dx * dx + dy * dy);
}

/** Whether (x, y) is within LOCK_RANGE of `ship`. */
export function inLockRange(ship: Nosed, x: number, y: number): boolean {
    const dx = x - ship.x;
    const dy = y - ship.y;
    return dx * dx + dy * dy <= RANGE2;
}

/**
 * How near (x, y) is to `ship`'s nose: the cosine of the angle off it, 1 dead ahead, -1
 * behind. What "nearest the nose" compares. 0 for a point on the ship itself.
 */
export function noseCos(ship: Nosed, x: number, y: number): number {
    const dx = x - ship.x;
    const dy = y - ship.y;
    const d2 = dx * dx + dy * dy;
    if (d2 === 0) return 0;
    return (dx * cosA(ship.angle) + dy * sinA(ship.angle)) / Math.sqrt(d2);
}

// --- the laser (#76) ---

/** A bolt lands this long after it is fired (0.5 s): its flight, and the news's head start. */
export const LASER_FLIGHT_TICKS = TELEGRAPH_TICKS;
/** From one shot to the next (7 s), counted from the first bolt. Ready at spawn. */
export const LASER_COOLDOWN_TICKS = 210;
/** A ship with more than one laser fires its bolts this far apart (each rolled on its own). */
export const LASER_VOLLEY_TICKS = 5;
/** A rock whose circle comes this close to the line of fire is in the way. */
export const LASER_CORRIDOR = 80;
/** A bolt past every rock hits with this chance; else it flies wide. */
export const LASER_ACCURACY = 0.8;
/** It gets past each rock in the way with this chance; else one of them takes it and breaks. */
export const LASER_PASS = 0.65;

/** The chance one bolt hits its target with `n` rocks in the way: LASER_ACCURACY × LASER_PASS^n. */
export function hitChance(n: number): number {
    let pass = 1;
    for (let i = 0; i < n; i++) pass *= LASER_PASS;
    return LASER_ACCURACY * pass;
}

let corridor: number[] = [];
let cAx = 0, cAy = 0, cDx = 0, cDy = 0, cLen2 = 0, cTick = 0, cSkip = -1;
let cIndex: NearIndex | undefined;
const visitCorridor = (i: number, x: number, y: number): void => {
    if (i === cSkip || rockTaken(cIndex!.field, i, cTick)) return;
    // Distance from the rock's centre to the segment, against the corridor plus its radius.
    const px = x - cAx;
    const py = y - cAy;
    let u = cLen2 > 0 ? (px * cDx + py * cDy) / cLen2 : 0;
    if (u < 0) return; // behind the shooter: not in the way
    if (u > 1) u = 1; // past the target: near the way, it counts
    const ex = px - u * cDx;
    const ey = py - u * cDy;
    const reach = LASER_CORRIDOR + cIndex!.field.radius[i];
    if (ex * ex + ey * ey <= reach * reach) corridor.push(i);
};

/**
 * The rocks in the way of a bolt from (ax, ay) to (bx, by) at `tick`: each whose circle comes within
 * LASER_CORRIDOR of the segment and whose centre is not behind the shooter, but `skip` (a rock that is the target) and any rock already gone or
 * due to break (`rockTaken`). Written into `out` (cleared first) in index order; returns how many.
 */
export function rocksInTheWay(index: NearIndex, tick: number, ax: number, ay: number, bx: number, by: number, out: number[], skip = -1): number {
    out.length = 0;
    corridor = out;
    cIndex = index;
    cAx = ax; cAy = ay; cDx = bx - ax; cDy = by - ay;
    cLen2 = cDx * cDx + cDy * cDy;
    cTick = tick;
    cSkip = skip;
    const half = Math.sqrt(cLen2) / 2;
    asteroidsNear(index, tick, ax + cDx / 2, ay + cDy / 2, half + LASER_CORRIDOR, visitCorridor);
    cIndex = undefined;
    out.sort((a, b) => a - b);
    return out.length;
}
