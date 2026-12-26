/**
 * Everything the HUD (#83) draws, as one plain object that Game fills each frame. Nothing in
 * `hud/` reads the network, the session or the sim: it draws this, and keeps only what it needs to
 * animate (when a weapon came ready, when a lock snapped, when a lock was lost).
 *
 * Positions of things in the world are world units; `view` turns them into screen px. Times are
 * seconds unless the name says otherwise. A field that a combat PR has not filled yet keeps the
 * value `emptyHud()` gives it, which the HUD draws as the spec's "empty" state.
 */
import { BUBBLE_RECHARGE_TICKS, LOCK_TICKS, MISSILE_LOCK_TICKS, RESPAWN_TICKS, TICK_RATE } from '@stroids/shared';

export interface HudState {
    /** The canvas in CSS px. Below PHONE_WIDTH the phone layout is used. */
    width: number;
    height: number;
    /** Touch controls (a phone or tablet): FIRE instead of Q, the weapon buttons. */
    touch: boolean;
    /** performance.now(), for pulses and fades. */
    nowMs: number;
    /** A page card (how to play, rename) is over where the top 3 is drawn (#109): the top 3 steps aside. */
    cardOverTop: boolean;
    /** The world point at the screen's centre, and the zoom (screen px per world unit). */
    view: { x: number; y: number; scale: number };

    me: HudMe;
    laser: HudWeapon;
    /** `owned` is ShipState.missile; it charges only on a lock on a ship. */
    missile: HudWeapon;
    /** Thrust upgrades, 0 to MAX_THRUSTERS (ShipState.thrusters, #77). */
    thrusters: number;
    /** You own a bubble (#78): the corner's shield sign, and spacing round your ship; the hexagon itself is Bubble.ts's. */
    bubble: boolean;
    /** Seconds until your bubble is back after a hit, 0 while it's up; of `bubbleRecharge` (BUBBLE_RECHARGE_TICKS). */
    bubbleLeft: number;
    bubbleRecharge: number;

    /** Your lock, or undefined for none. */
    lock: HudLock | undefined;
    /** A ship or a special rock is in your cone (lockable), so the cone brightens. */
    candidate: boolean;
    /** Ships locking you, in any order: the HUD ranks them. */
    threats: HudThreat[];
    /** A missile is chasing you (#79): the warning says MISSILE. */
    missileInbound: boolean;
    /** Other ships drawn this frame, for their name tags. */
    ships: HudShip[];
    /** The top 3, best first, then your own row if you are outside them. Empty while nobody scores. */
    top: HudTopRow[];
    /** Round trip; the HUD shows LAG only at 120 ms or more. */
    pingMs: number;
    /**
     * Words for the feedback slot above your ship (MISS, BLOCKED, SHIELDED, KILL +250, a pickup),
     * oldest first. Add one with `addNote`; the HUD fades each out and `addNote` drops old ones.
     */
    notes: HudNote[];
}

export interface HudMe {
    name: string;
    /** Predicted, so it moves the frame it changes. */
    score: number;
    alive: boolean;
    /** World position and heading in radians (0 is +x, clockwise on screen). */
    x: number;
    y: number;
    angle: number;
    /** While dead: seconds until the respawn, and the whole wait. */
    respawnLeft: number;
    respawnTotal: number;
    /** While dead: what did it. */
    death: HudDeath | undefined;
}

export interface HudDeath {
    cause: 'rock' | 'bolt' | 'missile';
    /** The shooter's name ('' for a rock). */
    killer: string;
}

/**
 * A weapon, as the lock charges it (#111: there are no cooldowns). With no lock it can use, it is
 * empty (`charge` 0, `left` Infinity); it fills while the lock is held, and is `ready` when a press
 * would fire: the lock held `need` seconds and the target in the cone.
 */
export interface HudWeapon {
    /** You have it. The laser always; the missile once picked up. */
    owned: boolean;
    /** Seconds of lock it needs: LOCK_TICKS for the laser, MISSILE_LOCK_TICKS for the missile. */
    need: number;
    /** 0 to 1: how much of `need` the lock has held. */
    charge: number;
    /** Seconds of lock still to hold; 0 once charged, Infinity with no lock it can use. */
    left: number;
    /** A press would fire now. */
    ready: boolean;
    /** Shots per trigger: the laser's bolts (ShipState.lasers). 1 for the missile. */
    shots: number;
}

export interface HudLock {
    kind: 'ship' | 'rock';
    /** Ship id or rock index: a new id is a new lock. */
    id: number;
    /** Where the target is drawn (world units). */
    x: number;
    y: number;
    /** The target's name; a rock's is ''. */
    name: string;
    /** 0 to 1 over the 2 s: the laser's charge. */
    progress: number;
    locked: boolean;
    /** 0 to 1 over the third second, with a launcher on a ship (the missile's charge); undefined otherwise. */
    missile?: number;
    /**
     * The target is in the cone, as the server tests it for a bolt fired now (#88: our ship as it is,
     * a ship target where this screen draws it, on the snapshot tick). A lock outlives a short trip
     * out of the cone (its grace), but the laser only fires at a target inside it, so FIRE shows
     * only while this holds.
     */
    inCone: boolean;
    /**
     * The chance the server will roll for a bolt fired now, in whole percent (hitChance × 100).
     * Worked out on our timelines (our ship and the rocks predicted, the target interpolated), so it
     * is the server's number 97 to 99% of the time: the rocks in the way can differ by a few ticks.
     */
    hit: number;
}

export interface HudThreat {
    id: number;
    name: string;
    /** Where the attacker is drawn (world units). */
    x: number;
    y: number;
    progress: number;
    locked: boolean;
    /** The tick its lock began: of two locked, the earlier locked first and is the one named. */
    since: number;
}

export interface HudShip {
    id: number;
    name: string;
    x: number;
    y: number;
    /** Has a bubble (the tag sits lower, clear of the hexagon). */
    bubble: boolean;
}

export interface HudTopRow {
    /** 1-based. */
    rank: number;
    name: string;
    score: number;
    you: boolean;
}

export interface HudNote {
    text: string;
    /** A colour from PALETTE (hud/palette.ts). */
    color: number;
    /** performance.now() when it was added. */
    atMs: number;
}

/** Notes older than this are dropped by `addNote` (the HUD's fade is shorter). */
export const NOTE_LIFE_MS = 1200;

/** Put a word in the feedback slot above your ship. */
export function addNote(s: HudState, text: string, color: number, nowMs: number): void {
    while (s.notes.length && nowMs - s.notes[0].atMs > NOTE_LIFE_MS) s.notes.shift();
    s.notes.push({ text, color, atMs: nowMs });
    if (s.notes.length > 4) s.notes.shift();
}

/** A HudState with nothing in it: the HUD before the first snapshot. */
export function emptyHud(width: number, height: number, touch: boolean, name: string): HudState {
    return {
        width, height, touch, nowMs: 0, cardOverTop: false, view: { x: 0, y: 0, scale: 1 },
        me: { name, score: 0, alive: false, x: 0, y: 0, angle: 0, respawnLeft: 0, respawnTotal: RESPAWN_TICKS / TICK_RATE, death: undefined },
        laser: { owned: true, need: LOCK_TICKS / TICK_RATE, charge: 0, left: Infinity, ready: false, shots: 1 },
        missile: { owned: false, need: MISSILE_LOCK_TICKS / TICK_RATE, charge: 0, left: Infinity, ready: false, shots: 1 },
        thrusters: 0, bubble: false, bubbleLeft: 0, bubbleRecharge: BUBBLE_RECHARGE_TICKS / TICK_RATE,
        lock: undefined, candidate: false, threats: [], missileInbound: false,
        ships: [], top: [], pingMs: 0, notes: [],
    };
}
