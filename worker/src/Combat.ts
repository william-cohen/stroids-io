import {
    LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, NO_LOCK, SNAPSHOT_EVERY, Threat,
    asteroidsNear, inArc, inLockRange, insideWalls, isSpecial, noseCos,
    type LockView, type NearIndex, type ShipState,
} from '@stroids/shared';
import { History, MAX_TICK_MOVE, type At } from './History';
import type { ShipGrid } from './ShipGrid';

/** The part of a World player that fights. */
export interface Fighter {
    readonly id: number;
    readonly ship: ShipState;
    /** Ticks behind its predicted tick this player's screen draws other ships, as it last reported (#88). None for a bot. */
    readonly viewLag?: number;
}

/** One player's lock. `target` is the ship it is on (kind Ship); `id` is its id, or the rock's index. */
interface Lock extends LockView {
    target: Fighter | undefined;
    /**
     * Ticks owed for time the target was out of the arc or range: up by SNAPSHOT_EVERY each
     * update it is out, down as much (to 0) each update it is in. Past LOCK_GRACE_TICKS the lock
     * is lost. So one long absence loses it after the grace, a brief wobble is forgiven, and a
     * target out more often than in can't be held however short each absence is.
     */
    away: number;
}

/** Counters for tests and the stats route. */
export interface CombatStats {
    /** Ships whose lock update threw (only a non-finite ship can); their lock is cleared. */
    lockErrors: number;
}

/**
 * Locks, for the World's tick loop: who each ship is holding in its front arc, and since when.
 * Later, firing and the queue of landings (#76).
 *
 * The lock is the server's alone; the client only draws what the snapshot says. It is updated
 * once per snapshot tick (`update`, after the World has built its ShipGrid), so `since` is a
 * snapshot tick. It never moves while the lock lasts, so the victim's countdown stays exact.
 *
 * The rules (#74): a live ship that isn't spawn-protected locks the one target nearest its
 * nose within LOCK_RANGE and LOCK_ARC; ships before special rocks, always (a ship coming into
 * the arc takes over from a rock, even a finished lock). A lock is kept until its target is
 * out of the arc or range for more than LOCK_GRACE_TICKS, or at once when the target dies, is
 * protected or leaves. Out "for more than LOCK_GRACE_TICKS" is a leaky bucket (`away`),
 * not a gap: in-out-in-out can't hold a target that is out most of the time. So two targets in the arc never take turns: the first keeps it. A new
 * target starts from zero.
 *
 * A ship target is tested where the shooter's screen drew it (#88): its view lag back, from
 * `history`, for arc, range and nearest-the-nose. The shooter is tested as it is now (its screen
 * predicts it), and so are rocks (both sides compute them for the same tick). Alive, protected
 * and gone are always now. So a dodge breaks a lock when the attacker's screen shows it.
 */
export class Combat<P extends Fighter> {
    private readonly locks = new Map<P, Lock>();
    /** Where every ship was over the last few ticks: `record` it every tick. */
    readonly history = new History<P>();
    private readonly then: At = { x: 0, y: 0 };
    readonly stats: CombatStats = { lockErrors: 0 };
    // Scratch for the queries, so `update` allocates nothing once warm.
    private readonly near: P[] = [];
    private shooter: ShipState | undefined;
    private heldRock = -1;
    private heldRockSeen = false;
    private bestRock = -1;
    private bestRockCos = -2;

    /** `index` is the World's own asteroid index (the one its tick steps with). */
    constructor(private readonly index: NearIndex) {}

    /** Note where everyone is after tick `t`: every tick, before any `update` for it. */
    record(players: Iterable<P>, t: number): void {
        this.history.record(players, t);
    }

    /**
     * Update every lock for snapshot tick `t`. `players` is everyone who can lock or be locked,
     * and `grid` holds them as of now (`record` has seen tick `t`).
     */
    update(players: Iterable<P>, grid: ShipGrid<P>, t: number): void {
        for (const p of players) {
            let lock = this.locks.get(p);
            if (!lock) {
                lock = { kind: LockKind.None, id: 0, since: 0, target: undefined, away: 0 };
                this.locks.set(p, lock);
            }
            try {
                this.updateOne(p, lock, grid, t);
            } catch (err) {
                // Only a non-finite ship can throw (the rock query checks its input): don't let it
                // stop everyone else's locks and the snapshots after them.
                this.shooter = undefined;
                clear(lock);
                this.stats.lockErrors++;
                console.error('lock update failed', p.id, err);
            }
        }
    }

    private updateOne(p: P, lock: Lock, grid: ShipGrid<P>, t: number): void {
        const near = this.near;
        const s = p.ship;
        // Steered every update, dead or alive, so it follows the client's clock without gaps.
        const lag = this.history.steerLag(p);
        if (!s.alive || s.shielded) return clear(lock);
        if (lock.kind === LockKind.Ship && !lockable(lock.target!)) clear(lock);

        // Ships: keep the one we have while it is seen or in grace; else the one nearest the nose.
        // Each where this shooter's screen drew it, `lag` ticks back: the grid holds them now, so
        // ask it for everyone who could have been in range then.
        const then = this.then;
        let best: P | undefined;
        let bestCos = -2;
        let heldSeen = false;
        grid.query(s.x, s.y, LOCK_RANGE + lag * MAX_TICK_MOVE, near);
        for (const o of near) {
            if (o === p || !lockable(o)) continue;
            this.history.at(o, lag, t, then);
            if (!inLockRange(s, then.x, then.y) || !inArc(s, then.x, then.y)) continue;
            if (o === lock.target) heldSeen = true;
            const c = noseCos(s, then.x, then.y);
            if (c > bestCos) {
                bestCos = c;
                best = o;
            }
        }
        if (lock.kind === LockKind.Ship) {
            if (keep(lock, heldSeen)) return;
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
            if (keep(lock, this.heldRockSeen)) return;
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
        this.history.forget(p);
        for (const lock of this.locks.values()) if (lock.target === p) clear(lock);
    }
}

/** A ship that can be locked: alive and not spawn-protected. */
function lockable(f: Fighter): boolean {
    return f.ship.alive && !f.ship.shielded;
}

/** Count this update into the lock's `away`; whether it is kept. */
function keep(lock: Lock, seen: boolean): boolean {
    lock.away = seen ? Math.max(0, lock.away - SNAPSHOT_EVERY) : lock.away + SNAPSHOT_EVERY;
    return lock.away <= LOCK_GRACE_TICKS;
}

function clear(lock: Lock): void {
    lock.kind = LockKind.None;
    lock.id = 0;
    lock.since = 0;
    lock.target = undefined;
    lock.away = 0;
}

function start(lock: Lock, kind: LockKind, id: number, target: Fighter | undefined, t: number): void {
    lock.kind = kind;
    lock.id = id;
    lock.since = t;
    lock.target = target;
    lock.away = 0;
}
