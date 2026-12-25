import {
    EffectKind, KILL_POINTS, LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, NO_EFFECTS, NO_LOCK, SNAPSHOT_EVERY, ShotResult,
    TELEGRAPH_TICKS, Threat,
    asteroidsNear, breakRock, brokenRocks, encodeEffect, encodeRockBroken, encodeShot, inArc, inLockRange, insideWalls, isSpecial, noseCos,
    type Effect, type LockView, type NearIndex, type ShipState, type Shot,
} from '@stroids/shared';
import type { ShipGrid } from './ShipGrid';

/** The part of a World player that fights. */
export interface Fighter {
    readonly id: number;
    readonly ship: ShipState;
    /** The players this one has in view (sent Enter, not yet Leave): who hears of its shots. */
    readonly visible: ReadonlySet<unknown>;
}

/** Everyone in the world, iterable more than once (a Map or a Set works). */
export interface Everyone<P> { values(): Iterable<P> }

/** How Combat sends a message to a player (a bot drops it). */
export type Send<P> = (to: P, msg: ArrayBuffer) => void;

/** An effect queued to land on a ship on a tick. */
interface Landing<P> { victim: P; effect: Effect }

/** A decided bolt, before it is sent: where it was aimed and what it strikes. */
export interface Bolt<P> {
    aim: LockView;
    /** The ship aimed at (aim.kind Ship), if it is still in the world. */
    target: P | undefined;
    result: ShotResult;
    /** The ship struck (result Ship) or the rock's index (result Rock); 0 when wide. */
    struck: number;
}

/** One player's lock. `target` is the ship it is on (kind Ship); `id` is its id, or the rock's index. */
interface Lock extends LockView {
    target: Fighter | undefined;
    /** The last tick the target was in the arc and in range. */
    lastSeen: number;
}

/**
 * Locks, shots and the queue of landings, for the World's tick loop: who each ship is holding in
 * its front arc, and since when, and what lands on whom on which tick.
 *
 * Landings (#76): a decided shot, a kill's points or an upgrade is queued for a later tick and
 * announced at once (a Shot, a RockBroken, an Effect), so clients predict it exactly. Per tick the
 * World calls `land(t)` before stepping and passes each player `effectsOf(p)` to its step. A
 * rock's break needs no landing: it goes into the shared field when decided (breakRock), which
 * every reader asks about by tick. Everything here works on Fighters, people or bots alike.
 *
 * The lock is the server's alone; the client only draws what the snapshot says. It is updated
 * once per snapshot tick (`update`, after the World has built its ShipGrid), so `since` and
 * `lastSeen` are snapshot ticks.
 *
 * The rules (#74): a live ship that isn't spawn-protected locks the one target nearest its
 * nose within LOCK_RANGE and LOCK_ARC; ships before special rocks, always (a ship coming into
 * the arc takes over from a rock, even a finished lock). A lock is kept until its target is
 * out of the arc or range for more than LOCK_GRACE_TICKS, or at once when the target dies, is
 * protected or leaves. So two targets in the arc never take turns: the first keeps it. A new
 * target starts from zero.
 */
export class Combat<P extends Fighter> {
    private readonly locks = new Map<P, Lock>();
    /** The last tick `update` ran, to tell a stall's skipped ticks from time that passed. */
    private lastUpdate = -1;
    // Scratch for the queries, so `update` allocates nothing once warm.
    private readonly near: P[] = [];
    private shooter: ShipState | undefined;
    private heldRock = -1;
    private heldRockSeen = false;
    private bestRock = -1;
    private bestRockCos = -2;
    /** Effects queued by the tick they land on. */
    private readonly queue = new Map<number, Array<Landing<P>>>();
    /** The effects landing this tick (`land`), by ship. */
    private readonly due = new Map<P, Effect[]>();
    /**
     * Called when a bolt decides a rock will break (on `landTick`), once the break is in the field: the
     * World's way to leave a drop (#77). Set once by whoever owns the Combat.
     */
    onRockBreak: ((index: number, landTick: number, players: Everyone<P>, send: Send<P>) => void) | undefined;
    /** Counters for tests and the overlay. */
    readonly stats = { shots: 0, hits: 0, rocks: 0, wide: 0, landed: 0, kills: 0 };

    /** `index` is the World's own asteroid index (the one its tick steps with). */
    constructor(private readonly index: NearIndex) {}

    /**
     * Update every lock for snapshot tick `t`. `players` is everyone who can lock or be locked,
     * and `grid` holds them as of now.
     */
    update(players: Iterable<P>, grid: ShipGrid<P>, t: number): void {
        // After a stall the World skips ticks: nobody flew in them, so they count for neither the
        // lock nor its grace.
        const skipped = this.lastUpdate >= 0 ? t - this.lastUpdate - SNAPSHOT_EVERY : 0;
        this.lastUpdate = t;
        for (const p of players) {
            let lock = this.locks.get(p);
            if (!lock) {
                lock = { kind: LockKind.None, id: 0, since: 0, target: undefined, lastSeen: 0 };
                this.locks.set(p, lock);
            } else if (skipped > 0 && lock.kind !== LockKind.None) {
                lock.since += skipped;
                lock.lastSeen += skipped;
            }
            this.updateOne(p, lock, grid, t);
        }
    }

    private updateOne(p: P, lock: Lock, grid: ShipGrid<P>, t: number): void {
        const near = this.near;
        const s = p.ship;
        if (!s.alive || s.shielded) return clear(lock);
        if (lock.kind === LockKind.Ship && !lockable(lock.target!)) clear(lock);

        // Ships: keep the one we have while it is seen or in grace; else the one nearest the nose.
        let best: P | undefined;
        let bestCos = -2;
        let heldSeen = false;
        grid.query(s.x, s.y, LOCK_RANGE, near);
        for (const o of near) {
            if (o === p || !lockable(o) || !inArc(s, o.ship.x, o.ship.y)) continue;
            if (o === lock.target) heldSeen = true;
            const c = noseCos(s, o.ship.x, o.ship.y);
            if (c > bestCos) {
                bestCos = c;
                best = o;
            }
        }
        if (lock.kind === LockKind.Ship) {
            if (heldSeen) lock.lastSeen = t;
            if (t - lock.lastSeen <= LOCK_GRACE_TICKS) return;
            clear(lock);
        }
        if (best) return start(lock, LockKind.Ship, best.id, best, t);

        // No ship to lock: special rocks inside the walls, by the same rules.
        this.shooter = s;
        this.heldRock = lock.kind === LockKind.Rock ? lock.id : -1;
        this.heldRockSeen = false;
        this.bestRock = -1;
        this.bestRockCos = -2;
        asteroidsNear(this.index, t, s.x, s.y, LOCK_RANGE, this.visitRock);
        this.shooter = undefined;
        if (lock.kind === LockKind.Rock) {
            if (this.heldRockSeen) lock.lastSeen = t;
            if (t - lock.lastSeen <= LOCK_GRACE_TICKS) return;
            clear(lock);
        }
        if (this.bestRock >= 0) start(lock, LockKind.Rock, this.bestRock, undefined, t);
    }

    /** Created once, so the rock query allocates nothing. */
    private readonly visitRock = (i: number, x: number, y: number): void => {
        const s = this.shooter!;
        if (!isSpecial(i) || !insideWalls(x, y) || !inLockRange(s, x, y) || !inArc(s, x, y)) return;
        if (i === this.heldRock) this.heldRockSeen = true;
        const c = noseCos(s, x, y);
        // Ties go to the lower index, so the order asteroidsNear visits in never matters.
        if (c > this.bestRockCos || (c === this.bestRockCos && i < this.bestRock)) {
            this.bestRockCos = c;
            this.bestRock = i;
        }
    };

    /** `p`'s lock as of the last update (NO_LOCK before its first). */
    lockOf(p: P): LockView {
        return this.locks.get(p) ?? NO_LOCK;
    }

    /** Whether `p` holds a complete lock at tick `t`. */
    locked(p: P, t: number): boolean {
        const lock = this.locks.get(p);
        return !!lock && lock.kind !== LockKind.None && t - lock.since >= LOCK_TICKS;
    }

    /** What `other` is doing to `victim` at tick `t`: locking it, locked on it, or neither. */
    threat(other: P, victim: P, t: number): Threat {
        const lock = this.locks.get(other);
        if (!lock || lock.target !== victim) return Threat.None;
        return t - lock.since >= LOCK_TICKS ? Threat.Locked : Threat.Locking;
    }

    /**
     * A player left: drop its lock, every lock on it (gone loses a lock at once), and whatever was
     * to land on it. Its own bolts still land: their victims have been told and predict them.
     */
    forget(p: P): void {
        this.locks.delete(p);
        for (const lock of this.locks.values()) if (lock.target === p) clear(lock);
        for (const list of this.queue.values()) {
            for (let i = list.length - 1; i >= 0; i--) if (list[i].victim === p) list.splice(i, 1);
        }
        this.due.delete(p);
    }

    // --- landings ---

    /** Queue `effect` to land on `p` on tick `tick` (later than the current one). */
    private schedule(p: P, tick: number, effect: Effect): void {
        let list = this.queue.get(tick);
        if (!list) this.queue.set(tick, (list = []));
        list.push({ victim: p, effect });
    }

    /**
     * Something that lands on `p`'s own ship on `tick` (points, an upgrade): queued, and told to its
     * player now, so it predicts it. `tick` should be at least TELEGRAPH_TICKS ahead.
     */
    telegraph(p: P, tick: number, effect: Effect, send: Send<P>): void {
        this.schedule(p, tick, effect);
        send(p, encodeEffect({ tick, ...effect }));
    }

    /**
     * Send a decided bolt, fired by `shooter` on `fireTick`, and queue its landing TELEGRAPH_TICKS
     * later: a bolt on the ship struck, or the rock's break. A Shot goes to the shooter, the ship aimed
     * at and whoever has either in view; a RockBroken to everyone. `players` is every player.
     */
    shoot(shooter: P, bolt: Bolt<P>, fireTick: number, players: Everyone<P>, send: Send<P>): void {
        const landTick = fireTick + TELEGRAPH_TICKS;
        let { result, struck } = bolt;
        if (result === ShotResult.Rock && !breakRock(this.index.field, struck, landTick)) {
            // Already gone or taken by an earlier bolt: this one flies on, wide.
            result = ShotResult.Wide;
            struck = 0;
        }
        if (result === ShotResult.Rock) this.onRockBreak?.(struck, landTick, players, send);
        if (result === ShotResult.Ship) this.schedule(bolt.target!, landTick, { kind: EffectKind.Bolt, value: shooter.id });
        this.stats.shots++;
        if (result === ShotResult.Ship) this.stats.hits++;
        else if (result === ShotResult.Rock) this.stats.rocks++;
        else this.stats.wide++;
        const shot: Shot = { shooter: shooter.id, aimKind: bolt.aim.kind, aimId: bolt.aim.id, result, struck, fireTick, landTick };
        const msg = encodeShot(shot);
        const target = bolt.target;
        for (const p of players.values()) {
            if (p === shooter || p === target || p.visible.has(shooter) || (target && p.visible.has(target))) send(p, msg);
        }
        if (result === ShotResult.Rock) {
            const broke = encodeRockBroken([{ index: struck, tick: landTick }]);
            for (const p of players.values()) send(p, broke);
        }
    }

    /** Gather what lands on tick `t`, for `effectsOf`. Call once per tick, before the players step. */
    land(t: number): void {
        this.due.clear();
        const list = this.queue.get(t);
        if (!list) return;
        this.queue.delete(t);
        for (const { victim, effect } of list) {
            let mine = this.due.get(victim);
            if (!mine) this.due.set(victim, (mine = []));
            mine.push(effect);
            this.stats.landed++;
        }
    }

    /** The effects landing on `p` this tick (`land`). */
    effectsOf(p: P): readonly Effect[] {
        return this.due.get(p) ?? NO_EFFECTS;
    }

    /**
     * `victim` was killed on tick `t` by a hit from the ship with id `killer`: the killer's points
     * land TELEGRAPH_TICKS later. They are decided now, not when fired, since a rock can get the
     * victim first. Nothing if the killer has left.
     */
    killed(killer: number, t: number, players: Everyone<P>, send: Send<P>): void {
        this.stats.kills++;
        for (const p of players.values()) {
            if (p.id === killer) return this.telegraph(p, t + TELEGRAPH_TICKS, { kind: EffectKind.Points, value: KILL_POINTS }, send);
        }
    }

    /**
     * The World skipped from tick `from` to `to` (a stall past MAX_CATCH_UP): whatever was to land on
     * a tick it never stepped lands on the first one it does (`to + 1`), so no shot is lost. Its
     * clients predicted it on its own tick; the snapshot after the stall corrects them.
     */
    skipped(from: number, to: number): void {
        const moved: Array<Landing<P>> = [];
        for (const [tick, list] of this.queue) {
            if (tick > from && tick <= to) {
                moved.push(...list);
                this.queue.delete(tick);
            }
        }
        for (const l of moved) this.schedule(l.victim, to + 1, l.effect);
    }

    /** The RockBroken a newcomer gets after Welcome: every rock still gone or about to break. Undefined if none. */
    brokenMessage(t: number): ArrayBuffer | undefined {
        const list = brokenRocks(this.index.field, t);
        return list.length ? encodeRockBroken(list) : undefined;
    }
}

/** A ship that can be locked: alive and not spawn-protected. */
function lockable(f: Fighter): boolean {
    return f.ship.alive && !f.ship.shielded;
}

function clear(lock: Lock): void {
    lock.kind = LockKind.None;
    lock.id = 0;
    lock.since = 0;
    lock.target = undefined;
    lock.lastSeen = 0;
}

function start(lock: Lock, kind: LockKind, id: number, target: Fighter | undefined, t: number): void {
    lock.kind = kind;
    lock.id = id;
    lock.since = t;
    lock.target = target;
    lock.lastSeen = t;
}
