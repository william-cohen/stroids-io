/**
 * Drops (#77): what a special rock or a dead ship leaves behind, and what taking one does.
 *
 * Every number here is a rule of the game. The server alone rolls and claims (worker/src/Drops.ts);
 * the client draws what it is told and, for its own ship, only ever sees the claim as an `Effect`
 * landing TELEGRAPH_TICKS later (effects.ts), so nothing in here has to be bit-exact.
 *
 * A drop has two ticks: it **opens** (it can be taken, and is drawn) and it **expires** (gone).
 * A drop announced when a laser decides to break a rock opens on the tick the rock breaks; one a
 * kill leaves opens TELEGRAPH_TICKS after the kill. Either way every client hears of it before its
 * own prediction reaches the opening tick (up to about 350 ms of round trip), so what you see of a
 * drop, and of yourself beside it, is the same tick the server decides the claim on.
 */
import { GAME_SIZE, TICK_RATE } from '../constants';
import { EffectKind, TELEGRAPH_TICKS, Upgrade, type Effect } from './effects';
import type { ShipState } from './ship';

/** What a drop is. On the wire as a u8. */
export const DropKind = { Laser: 1, Thrusters: 2, Points: 3, Shield: 4, Missile: 5 } as const;
export type DropKind = (typeof DropKind)[keyof typeof DropKind];

/** The odds a drop from a special rock is each kind, in percent (they add to 100). */
export const DROP_ODDS: ReadonlyArray<readonly [DropKind, number]> = [
    [DropKind.Laser, 25],
    [DropKind.Thrusters, 20],
    [DropKind.Points, 20],
    [DropKind.Shield, 20],
    [DropKind.Missile, 15],
];

/** What a Points drop is worth (a spare upgrade is worth SPARE_UPGRADE_POINTS, the same). */
export const DROP_POINTS = 100;
/** Coming this close (centre to centre) to an open drop claims it. */
export const PICKUP_RADIUS = 60;
/** A drop stays 20 s, from the tick it opens. */
export const DROP_LIFE_TICKS = 20 * TICK_RATE;
/** And blinks for the last 5 s. */
export const DROP_BLINK_TICKS = 5 * TICK_RATE;
/** A kill's drop opens this long after the kill: the explosion first, then the loot. */
export const KILL_DROP_DELAY = TELEGRAPH_TICKS;
/** Drops stay this far inside the walls, so the icon is whole and the whole of it can be reached. */
export const DROP_MARGIN = 40;

/** One drop, as the server announces it (Drops on the wire). */
export interface Drop {
    id: number;
    kind: DropKind;
    x: number;
    y: number;
    /** From this tick it can be taken (and is drawn). */
    openTick: number;
    /** Gone from this tick on. */
    expiryTick: number;
}

/** The upgrade a drop of `kind` gives, or 0 for Points. */
export function upgradeOf(kind: DropKind): number {
    switch (kind) {
        case DropKind.Laser: return Upgrade.Laser;
        case DropKind.Thrusters: return Upgrade.Thrusters;
        case DropKind.Shield: return Upgrade.Bubble;
        case DropKind.Missile: return Upgrade.Missile;
        default: return 0;
    }
}

/** The drop an upgrade of a ship is, when the ship dies. */
export function dropOf(u: number): DropKind | 0 {
    switch (u) {
        case Upgrade.Laser: return DropKind.Laser;
        case Upgrade.Thrusters: return DropKind.Thrusters;
        case Upgrade.Bubble: return DropKind.Shield;
        case Upgrade.Missile: return DropKind.Missile;
        default: return 0;
    }
}

/** What taking a drop of `kind` does to the ship, as the effect that lands on it. */
export function dropEffect(kind: DropKind): Effect {
    const u = upgradeOf(kind);
    return u ? { kind: EffectKind.Upgrade, value: u } : { kind: EffectKind.Points, value: DROP_POINTS };
}

/**
 * Roll a kind by DROP_ODDS among `kinds` (the odds of the others are shared out in proportion).
 * `rand` returns a float in [0, 1).
 */
export function rollKind(rand: () => number, kinds: ReadonlyArray<DropKind> = ALL_KINDS): DropKind {
    let total = 0;
    for (const [k, w] of DROP_ODDS) if (kinds.includes(k)) total += w;
    let at = rand() * total;
    let last: DropKind = DropKind.Points;
    for (const [k, w] of DROP_ODDS) {
        if (!kinds.includes(k)) continue;
        last = k;
        if (at < w) return k;
        at -= w;
    }
    return last;
}

export const ALL_KINDS: ReadonlyArray<DropKind> = DROP_ODDS.map(([k]) => k);

/**
 * The upgrades `s` holds, one entry per piece: its extra lasers, each thruster level, a bubble, a
 * missile launcher. What it can leave behind when a weapon kills it. `out` is cleared first.
 */
export function heldUpgrades(s: ShipState, out: number[] = []): number[] {
    out.length = 0;
    for (let i = 1; i < s.lasers; i++) out.push(Upgrade.Laser);
    for (let i = 0; i < s.thrusters; i++) out.push(Upgrade.Thrusters);
    if (s.bubble) out.push(Upgrade.Bubble);
    if (s.missile) out.push(Upgrade.Missile);
    return out;
}

/** `v` kept inside the walls, with DROP_MARGIN to spare. */
export function insideDrop(v: number): number {
    return Math.min(GAME_SIZE - DROP_MARGIN, Math.max(DROP_MARGIN, v));
}

/** Whether a ship at (x, y) is close enough to claim `d`. */
export function inReach(d: Drop, x: number, y: number): boolean {
    const dx = x - d.x;
    const dy = y - d.y;
    return dx * dx + dy * dy <= PICKUP_RADIUS * PICKUP_RADIUS;
}

/** Whether `d` can be taken at `tick`. */
export function isOpen(d: Drop, tick: number): boolean {
    return tick >= d.openTick && tick < d.expiryTick;
}
