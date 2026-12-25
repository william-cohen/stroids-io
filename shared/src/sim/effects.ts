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
import { TICK_RATE } from '../constants';
import { MAX_LASERS, MAX_THRUSTERS, type ShipState } from './ship';

/** How far ahead the server announces a decision: a bolt's flight, 0.5 s. */
export const TELEGRAPH_TICKS = 15;

export const EffectKind = {
    /** A laser bolt lands. One kills, unless a bubble that is up takes it (#78). `value`: the shooter's id. */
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

/** The bubble is down this long (3 s) from the hit it took, then it blocks again. */
export const BUBBLE_RECHARGE_TICKS = 3 * TICK_RATE;

/** Whether `s`'s bubble blocks a bolt landing on `tick`: owned, and past its recharge (the tick it returns on counts). */
export function bubbleUp(s: ShipState, tick: number): boolean {
    return s.bubble && tick >= s.bubbleReadyTick;
}

/**
 * Whether `s`'s bubble blocks on `tick` once `effects` have been applied to it: what `stepPlayer`
 * sees when the hits come, since upgrades land first. For a caller that must ask before the step
 * (the server, to credit the killer of a ship the step will reset).
 */
export function bubbleUpWith(s: ShipState, tick: number, effects: readonly Effect[]): boolean {
    if (s.bubble) return tick >= s.bubbleReadyTick;
    for (const e of effects) if (e.kind === EffectKind.Upgrade && e.value === Upgrade.Bubble) return true;
    return false;
}

/** Whether `a` comes before `b` for the credit: the lower shooter id, then the Bolt before the Pierce. */
function earlier(a: Effect, b: Effect): boolean {
    return a.value < b.value || (a.value === b.value && a.kind < b.kind);
}

/** The index of the first hit in `effects` that is the earliest by `earlier`, among Bolts only if `boltsOnly`; -1 if none. */
function firstHit(effects: readonly Effect[], boltsOnly: boolean, skip: number): number {
    let best = -1;
    for (let i = 0; i < effects.length; i++) {
        const e = effects[i];
        if (i === skip || (boltsOnly ? e.kind !== EffectKind.Bolt : !isHit(e))) continue;
        if (best < 0 || earlier(e, effects[best])) best = i;
    }
    return best;
}

/**
 * The bolt a bubble that is up takes, of those landing together on one tick: the one from the
 * lowest shooter id, so server and client agree whatever order they heard of them in. A Pierce is
 * never taken, and a bubble takes one bolt only. Undefined if there is none.
 */
export function absorbedBolt(effects: readonly Effect[]): Effect | undefined {
    const i = firstHit(effects, true, -1);
    return i < 0 ? undefined : effects[i];
}

/**
 * The hit that kills, of those landing together on one tick: the one from the lowest shooter id,
 * so server and client agree whatever order they heard of them in. If the ship's bubble is up
 * (`bubble`) it first takes `absorbedBolt`, and that one doesn't count. Undefined when nothing
 * kills (no hit, or only the one the bubble took).
 */
export function killingHit(effects: readonly Effect[], bubble = false): Effect | undefined {
    const skip = bubble ? firstHit(effects, true, -1) : -1;
    const i = firstHit(effects, false, skip);
    return i < 0 ? undefined : effects[i];
}

/** Whether a bolt that landed on `tick` was taken by `s`'s bubble: its recharge began on that tick. */
export function tookBolt(s: Pick<ShipState, 'bubble' | 'bubbleReadyTick'>, tick: number): boolean {
    return s.bubble && s.bubbleReadyTick === tick + BUBBLE_RECHARGE_TICKS;
}
