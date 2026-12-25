import {
    LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, NO_LOCK, SNAPSHOT_EVERY, Threat,
    asteroidsNear, inArc, inLockRange, insideWalls, isSpecial, noseCos,
    type LockView, type NearIndex, type ShipState,
} from '@stroids/shared';
import type { ShipGrid } from './ShipGrid';

/** The part of a World player that fights. */
export interface Fighter {
    readonly id: number;
    readonly ship: ShipState;
}

/** One player's lock. `target` is the ship it is on (kind Ship); `id` is its id, or the rock's index. */
interface Lock extends LockView {
    target: Fighter | undefined;
    /** The last tick the target was in the arc and in range. */
    lastSeen: number;
}

/**
 * Locks, for the World's tick loop: who each ship is holding in its front arc, and since when.
 * Later, firing and the queue of landings (#76).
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
     * The ship locking `victim`, or that has it locked (the longest-held, if several), or
     * undefined. As of the last update: the same snapshot tick that tells a person by the threat
     * byte, so a bot hears of a lock on it when a person would have it sent.
     */
    lockerOf(victim: P): P | undefined {
        let best: P | undefined;
        let since = Infinity;
        for (const [p, lock] of this.locks) {
            if (lock.target === victim && lock.since < since) {
                best = p;
                since = lock.since;
            }
        }
        return best;
    }

    /** A player left: drop its lock, and every lock on it (gone loses a lock at once). */
    forget(p: P): void {
        this.locks.delete(p);
        for (const lock of this.locks.values()) if (lock.target === p) clear(lock);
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
