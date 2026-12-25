/**
 * Effects: what the server decides happens to a ship on a tick, beside its keys (#76).
 *
 * `stepPlayer` takes the effects landing on the ship this tick, so the server, the client's
 * prediction and every replay run the same rule. Most are *telegraphed*: decided TELEGRAPH_TICKS
 * before the tick they land on and sent at once, so a client hears of one before it predicts that
 * tick (up to about 350 ms of round trip) and its prediction stays exact. One that can't be
 * telegraphed (a missile's hit, #79) is applied by the server on the tick it happens, and the
 * client learns of it from the next snapshot, as a correction.
 *
 * The order effects arrive in never matters: a step applies them by kind (upgrades, then points,
 * then hits), and within a kind they commute.
 */
import { MAX_LASERS, MAX_THRUSTERS, type ShipState } from './ship';

/** How far ahead the server announces a decision: a bolt's flight, 0.5 s. */
export const TELEGRAPH_TICKS = 15;

export const EffectKind = {
    /** A laser bolt lands. One kills, unless a bubble takes it (#78). `value`: the shooter's id. */
    Bolt: 1,
    /** A hit the bubble doesn't stop (a missile, #79). `value`: the shooter's id. */
    Pierce: 2,
    /** Points added to the score (a kill's, a drop's). `value`: how many. */
    Points: 3,
    /** An upgrade (a drop, #77, or the dev loadout). `value`: an Upgrade. */
    Upgrade: 4,
} as const;
export type EffectKind = (typeof EffectKind)[keyof typeof EffectKind];

export interface Effect {
    kind: EffectKind;
    value: number;
}

export const Upgrade = { Laser: 1, Thrusters: 2, Bubble: 3, Missile: 4 } as const;
export type Upgrade = (typeof Upgrade)[keyof typeof Upgrade];

/** What a weapon kill is worth to the shooter. */
export const KILL_POINTS = 250;
/** What an upgrade already at its limit is worth instead. */
export const SPARE_UPGRADE_POINTS = 100;

/** What killed a ship. On the wire in Died as a u8. */
export const DeathCause = { Rock: 0, Bolt: 1, Missile: 2 } as const;
export type DeathCause = (typeof DeathCause)[keyof typeof DeathCause];

export const NO_EFFECTS: readonly Effect[] = Object.freeze([]);

/** Whether `e` is a hit (it can kill). */
export function isHit(e: Effect): boolean {
    return e.kind === EffectKind.Bolt || e.kind === EffectKind.Pierce;
}

/** Add an upgrade to `s`'s loadout, or SPARE_UPGRADE_POINTS if it is at its limit. */
export function applyUpgrade(s: ShipState, u: number): void {
    if (u === Upgrade.Laser && s.lasers < MAX_LASERS) s.lasers++;
    else if (u === Upgrade.Thrusters && s.thrusters < MAX_THRUSTERS) s.thrusters++;
    else if (u === Upgrade.Bubble && !s.bubble) {
        s.bubble = true;
        s.bubbleReadyTick = 0;
    } else if (u === Upgrade.Missile && !s.missile) s.missile = true;
    else s.score += SPARE_UPGRADE_POINTS;
}

/** Upgrades, then points: the effects that build a ship up. */
export function applyGains(s: ShipState, effects: readonly Effect[]): void {
    for (const e of effects) if (e.kind === EffectKind.Upgrade) applyUpgrade(s, e.value);
    for (const e of effects) if (e.kind === EffectKind.Points) s.score += e.value;
}

/**
 * The hit that kills, of those landing together on one tick: the one from the lowest shooter id,
 * so server and client agree whatever order they heard of them in. (#78 skips the bolt a bubble
 * takes; a Pierce is never taken.) Undefined when there is no hit.
 */
export function killingHit(effects: readonly Effect[]): Effect | undefined {
    let best: Effect | undefined;
    for (const e of effects) {
        if (!isHit(e)) continue;
        if (!best || e.value < best.value || (e.value === best.value && e.kind < best.kind)) best = e;
    }
    return best;
}
