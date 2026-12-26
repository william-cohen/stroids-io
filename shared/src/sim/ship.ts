import { GAME_SIZE, TICK_RATE } from '../constants';
import { ANGLE_UNITS, cosA, sinA, wrapAngle } from './trig';

/**
 * One ship's physics, stepped once per tick. The same code runs on the server
 * (authority), in the client (prediction) and in tests (replay), so it must give the
 * same bits everywhere: every value is kept float32 with Math.fround after each
 * operation (+ - * / on float32 inputs, rounded once, is exact on every engine), and
 * angles are integers. Being float32 also makes the wire encoding lossless.
 */
export interface ShipState {
    x: number;
    y: number;
    /** Velocity in world units per tick. */
    vx: number;
    vy: number;
    /** Binary angle, see trig.ts. */
    angle: number;
    /** Whether thrust was applied on the last step (drawn as the flame). */
    thrusting: boolean;
    /** False from the tick it hit an asteroid until it respawns (see collide.ts). */
    alive: boolean;
    /** While dead, the tick it comes back on; while alive, the tick it (re)spawned on. */
    respawnTick: number;
    /** Points: +1 every 3 ticks alive (10 a second), back to 0 on death. */
    score: number;
    /**
     * Set by the server after it skips ticks (a stall): the ship can't die until the first
     * tick it touches no asteroid, so a rock that jumped onto it during the skip is harmless.
     */
    grace: boolean;
    /**
     * Spawn protection: rocks can't kill a ship that has just (re)spawned until its player
     * first thrusts, and then not for SHIELD_LINGER_TICKS after that (see collide.ts).
     * No score accrues while it lasts.
     */
    shielded: boolean;
    /** While shielded: 0 until the first thrust, then the ticks of shield left (counting down). */
    shieldLinger: number;
    // The loadout (#76): what this life has picked up. Spawn and death reset it; only effects change it.
    /** Bolts per shot, 1 to MAX_LASERS. */
    lasers: number;
    /** Thrust levels, 0 to MAX_THRUSTERS (#77). */
    thrusters: number;
    /** Owns the missile launcher (#79). */
    missile: boolean;
    /** Owns the shield bubble (#78): it is up at ticks from `bubbleReadyTick` on. */
    bubble: boolean;
    bubbleReadyTick: number;
    /**
     * The small rock the bubble last stopped (#112), which can't touch this ship while the bubble is down
     * (it breaks TELEGRAPH_TICKS after the touch, for everyone); -1 when none. Back to -1 on the tick the
     * bubble is up again, and with the loadout.
     */
    rammed: number;
}

/** Most laser bolts and thruster levels a ship can have. */
export const MAX_LASERS = 3;
export const MAX_THRUSTERS = 3;

/**
 * Input bits for one tick, sent as a u8; bits 5-7 must be zero. The fire bits are for the server
 * alone (it decides whether a shot goes): flight and prediction never read them.
 */
export const INPUT_THRUST = 1 << 0;
export const INPUT_LEFT = 1 << 1;
export const INPUT_RIGHT = 1 << 2;
export const INPUT_FIRE_LASER = 1 << 3;
export const INPUT_FIRE_MISSILE = 1 << 4;
export const INPUT_MASK = 0x1f;
export type InputBits = number;

const f = Math.fround;

/** Thrust acceleration, world units per second per tick (2019: 30). */
export const THRUST = 30;
/** Each thruster level (#77) adds this much of THRUST: +12%, up to MAX_THRUSTERS levels. */
export const THRUST_PER_LEVEL = 0.12;
/**
 * The thrust of each level, 0 to MAX_THRUSTERS, rounded once to float32 like every other value in the
 * step. Level 0 is THRUST itself, so a bare ship flies bit for bit as before.
 */
export const THRUSTS: readonly number[] = Array.from({ length: MAX_THRUSTERS + 1 }, (_, level) => f(THRUST * (1 + THRUST_PER_LEVEL * level)));
/** Velocity drag factor per second (2019: 1.75). */
export const DRAG = f(1.75);
/** Seconds per tick, as float32. */
export const DT = f(1 / TICK_RATE);
/** Turn speed in binary angle units per tick: 3 rad/s at 30 Hz is 65.19, rounded. */
export const TURN_PER_TICK = Math.round((3 / TICK_RATE / (2 * Math.PI)) * ANGLE_UNITS);

export function createShip(x: number, y: number, angle = 0): ShipState {
    return {
        x: f(x), y: f(y), vx: 0, vy: 0, angle: wrapAngle(angle), thrusting: false,
        alive: true, respawnTick: 0, score: 0, grace: false, shielded: false, shieldLinger: 0,
        lasers: 1, thrusters: 0, missile: false, bubble: false, bubbleReadyTick: 0, rammed: -1,
    };
}

/** Back to a bare ship: one laser and nothing else. Spawn and death do this. */
export function resetLoadout(s: ShipState): void {
    s.lasers = 1;
    s.thrusters = 0;
    s.missile = false;
    s.bubble = false;
    s.bubbleReadyTick = 0;
    s.rammed = -1;
}

export function copyShip(from: ShipState, to: ShipState): ShipState {
    to.x = from.x;
    to.y = from.y;
    to.vx = from.vx;
    to.vy = from.vy;
    to.angle = from.angle;
    to.thrusting = from.thrusting;
    to.alive = from.alive;
    to.respawnTick = from.respawnTick;
    to.score = from.score;
    to.grace = from.grace;
    to.shielded = from.shielded;
    to.shieldLinger = from.shieldLinger;
    to.lasers = from.lasers;
    to.thrusters = from.thrusters;
    to.missile = from.missile;
    to.bubble = from.bubble;
    to.bubbleReadyTick = from.bubbleReadyTick;
    to.rammed = from.rammed;
    return to;
}

/** Whether two states are the same bits in every field. */
export function sameShip(a: ShipState, b: ShipState): boolean {
    return a.x === b.x && a.y === b.y && a.vx === b.vx && a.vy === b.vy && a.angle === b.angle
        && a.thrusting === b.thrusting && a.alive === b.alive && a.respawnTick === b.respawnTick
        && a.score === b.score && a.grace === b.grace && a.shielded === b.shielded
        && a.shieldLinger === b.shieldLinger && sameLoadout(a, b);
}

/** Whether two states have the same loadout. */
export function sameLoadout(a: ShipState, b: ShipState): boolean {
    return a.lasers === b.lasers && a.thrusters === b.thrusters && a.missile === b.missile
        && a.bubble === b.bubble && a.bubbleReadyTick === b.bubbleReadyTick && a.rammed === b.rammed;
}

/**
 * Advance `s` by one tick under `bits`, in place, without allocating. Order as in 2019:
 * thrust along the current facing, then turn, then `vel += (thrust - vel*drag)*dt`,
 * then `pos += vel`. A wall stops the ship on that axis.
 */
export function stepShip(s: ShipState, bits: InputBits): void {
    let tx = 0;
    let ty = 0;
    s.thrusting = (bits & INPUT_THRUST) !== 0;
    if (s.thrusting) {
        const thrust = THRUSTS[s.thrusters];
        tx = f(thrust * cosA(s.angle));
        ty = f(thrust * sinA(s.angle));
    }
    if (bits & INPUT_LEFT) s.angle -= TURN_PER_TICK;
    if (bits & INPUT_RIGHT) s.angle += TURN_PER_TICK;
    s.angle = wrapAngle(s.angle);

    s.vx = f(s.vx + f(f(tx - f(s.vx * DRAG)) * DT));
    s.vy = f(s.vy + f(f(ty - f(s.vy * DRAG)) * DT));
    s.x = f(s.x + s.vx);
    s.y = f(s.y + s.vy);

    if (s.x < 0) { s.x = 0; s.vx = 0; }
    else if (s.x > GAME_SIZE) { s.x = GAME_SIZE; s.vx = 0; }
    if (s.y < 0) { s.y = 0; s.vy = 0; }
    else if (s.y > GAME_SIZE) { s.y = GAME_SIZE; s.vy = 0; }
}
