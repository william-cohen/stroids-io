/**
 * The missile (#79): a slow homing projectile, a real object in the server's world. One hit kills,
 * through the bubble; a rock stops it.
 *
 * Its flight is a function of its own state and where its target is each tick, in the sim's
 * bit-exact math (float32 positions, the trig table, `+ - * /` and `Math.sqrt`), so a client can
 * run a missile aimed at its own ship forward to the tick it predicts, exactly as the server
 * will fly it (#79: so the victim sees it where it really is).
 *
 * Per tick, after every ship has flown: `steerMissile` turns it toward its target, `moveMissile`
 * flies it, and the sweep tests (`sweepShip`, `sweepRocks`) find the first thing the line it flew
 * touched, so a fast missile never passes through a ship or rock between ticks.
 */
import { GAME_SIZE } from '../constants';
import { asteroidsNear, type NearIndex } from './asteroids';
import { SHIP_RADIUS } from './collide';
import { ANGLE_UNITS, cosA, sinA, wrapAngle } from './trig';
import type { ShipState } from './ship';

/** From one missile to the next (13 s). Ready when the launcher is picked up, and at every new life. */
export const MISSILE_COOLDOWN_TICKS = 390;
/** Units a tick. A ship's top speed is THRUST / DRAG, about 17, so a ship can outrun it. */
export const MISSILE_SPEED = 12;
/** Most it turns in a tick toward its target: 2.5°, in binary angle units. */
export const MISSILE_TURN = Math.round((2.5 / 360) * ANGLE_UNITS);
/** It flies this long (5 s), then fizzles. */
export const MISSILE_LIFE_TICKS = 150;
/** Its collision circle. */
export const MISSILE_RADIUS = 6;
/** It is launched this far ahead of the shooter's centre, clear of its own ship. */
export const MISSILE_LAUNCH_OFFSET = SHIP_RADIUS + MISSILE_RADIUS + 4;

/** Why a missile ended. On the wire as a u8. */
export const MissileEnd = { Expired: 0, Ship: 1, Rock: 2, Wall: 3 } as const;
export type MissileEnd = (typeof MissileEnd)[keyof typeof MissileEnd];

export interface MissileState {
    /** u16, never 0. */
    id: number;
    /** The ship that fired it, which it can never hit. */
    shooter: number;
    /** The ship it chases; 0 once that ship has died or left (it flies straight on). */
    target: number;
    x: number;
    y: number;
    /** Binary angle, the way it flies. */
    angle: number;
    /** The tick it was fired on: it flies from the next one, and ends at born + MISSILE_LIFE_TICKS. */
    born: number;
}

const f = Math.fround;

export function copyMissile(from: MissileState, to: MissileState): MissileState {
    to.id = from.id;
    to.shooter = from.shooter;
    to.target = from.target;
    to.x = from.x;
    to.y = from.y;
    to.angle = from.angle;
    to.born = from.born;
    return to;
}

/** A missile fired by `shooter` (id `shooterId`) at ship `target` on tick `tick`, from just ahead of its nose. */
export function launchMissile(id: number, shooterId: number, shooter: ShipState, target: number, tick: number): MissileState {
    const angle = wrapAngle(shooter.angle);
    return {
        id, shooter: shooterId, target, angle, born: tick,
        x: f(shooter.x + f(MISSILE_LAUNCH_OFFSET * cosA(angle))),
        y: f(shooter.y + f(MISSILE_LAUNCH_OFFSET * sinA(angle))),
    };
}

/** Candidate turns, tried in this order: no turn wins a tie, then the smaller turn. */
const TURNS = [0, -7, 7, -14, 14, -MISSILE_TURN, MISSILE_TURN];

/**
 * Turn `m` toward (tx, ty) by at most MISSILE_TURN: whichever candidate turn points its nose most
 * nearly at it (the largest dot product with the direction to it, which needs no angle). A target
 * behind it turns it the full step (dead behind, to the left: the first of equals wins). Exact math only.
 */
export function steerMissile(m: MissileState, tx: number, ty: number): void {
    const dx = tx - m.x;
    const dy = ty - m.y;
    let best = 0;
    let bestDot = -Infinity;
    for (const k of TURNS) {
        const d = cosA(m.angle + k) * dx + sinA(m.angle + k) * dy;
        if (d > bestDot) {
            bestDot = d;
            best = k;
        }
    }
    m.angle = wrapAngle(m.angle + best);
}

/** Fly `m` one tick along its angle. */
export function moveMissile(m: MissileState): void {
    m.x = f(m.x + f(MISSILE_SPEED * cosA(m.angle)));
    m.y = f(m.y + f(MISSILE_SPEED * sinA(m.angle)));
}

/** Whether (x, y) is outside the walls, where a missile ends. */
export function outsideWalls(x: number, y: number): boolean {
    return x < 0 || x > GAME_SIZE || y < 0 || y > GAME_SIZE;
}

/**
 * Where along a tick's flight a moving point first comes within `reach` of the origin: the start
 * of the tick is u = 0, the end u = 1. (ax, ay) is where it is relative to the thing it may hit at
 * the start, (bx, by) at the end. Returns u in [0, 1], or -1 if it never does. Exact math only.
 */
export function sweepFirst(ax: number, ay: number, bx: number, by: number, reach: number): number {
    const r2 = reach * reach;
    const c = ax * ax + ay * ay - r2;
    if (c <= 0) return 0;
    const dx = bx - ax;
    const dy = by - ay;
    const a = dx * dx + dy * dy;
    if (a === 0) return -1;
    const b = ax * dx + ay * dy;
    if (b >= 0) return -1; // moving apart
    const disc = b * b - a * c;
    if (disc < 0) return -1;
    const u = (-b - Math.sqrt(disc)) / a;
    return u <= 1 ? u : -1;
}

/**
 * Where along this tick's flight missile `m` (at (px, py) before it moved, at m.x, m.y after) first
 * touches `ship` (which flew this tick too: it was at (x - vx, y - vy) before), or -1 if it doesn't.
 */
export function sweepShip(px: number, py: number, m: MissileState, ship: ShipState): number {
    const sx0 = ship.x - ship.vx;
    const sy0 = ship.y - ship.vy;
    return sweepFirst(px - sx0, py - sy0, m.x - ship.x, m.y - ship.y, SHIP_RADIUS + MISSILE_RADIUS);
}

/** The first rock a missile's flight touched: its index (-1: none) and where along the flight. */
export interface RockContact { rock: number; u: number }

let sm: MissileState | undefined;
let sPx = 0, sPy = 0;
let sField: NearIndex['field'] | undefined;
let sOut: RockContact = { rock: -1, u: 2 };
const visitRock = (i: number, x: number, y: number): void => {
    const field = sField!;
    const m = sm!;
    // (x, y) is the rock at the end of the tick, the copy nearest the missile; it was vx, vy back before it.
    const u = sweepFirst(sPx - (x - field.vx[i]), sPy - (y - field.vy[i]), m.x - x, m.y - y, MISSILE_RADIUS + field.radius[i]);
    if (u < 0) return;
    // The earliest wins; a tie goes to the lower index, so the order asteroidsNear visits in never matters.
    if (u < sOut.u || (u === sOut.u && i < sOut.rock)) {
        sOut.u = u;
        sOut.rock = i;
    }
};

/**
 * The first rock missile `m` touched flying tick `tick` from (px, py) to where it is now: rocks gone
 * at `tick` are never touched. Written into `out`, which it returns.
 */
export function sweepRocks(index: NearIndex, tick: number, px: number, py: number, m: MissileState, out: RockContact): RockContact {
    out.rock = -1;
    out.u = 2;
    sm = m;
    sPx = px;
    sPy = py;
    sField = index.field;
    sOut = out;
    const mx = (px + m.x) / 2;
    const my = (py + m.y) / 2;
    // Every rock within reach at any point of the tick: half the flight, the missile, and a rock's move.
    const r = MISSILE_SPEED / 2 + MISSILE_RADIUS + index.field.maxSpeed;
    asteroidsNear(index, tick, mx, my, r, visitRock);
    sm = undefined;
    sField = undefined;
    if (out.rock < 0) out.u = -1;
    return out;
}
