import {
    INPUT_FIRE_LASER, LASER_ACCURACY, LASER_PASS, LASER_VOLLEY_TICKS,
    EffectKind, KILL_POINTS, LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, NO_EFFECTS, NO_LOCK, SNAPSHOT_EVERY, ShotResult,
    TELEGRAPH_TICKS, Threat,
    asteroidAt, asteroidsNear, breakRock, rockTaken, rocksInTheWay, brokenRocks, encodeEffect, encodeRockBroken, encodeShot, inArc, inLockRange, insideWalls, isSpecial, noseCos,
    type Effect, type LockView, type NearIndex, type Point, type ShipState, type Shot,
} from '@stroids/shared';
import { History, MAX_TICK_MOVE, type At } from './History';
import type { ShipGrid } from './ShipGrid';

/** The part of a World player that fights. */
export interface Fighter {
    readonly id: number;
    readonly ship: ShipState;
    /** Ticks behind its predicted tick this player's screen draws other ships, as it last reported (#88). None for a bot. */
    readonly viewLag?: number;
    /** The players this one has in view (sent Enter, not yet Leave): who hears of its shots. */
    readonly visible: ReadonlySet<unknown>;
    /** The keys it flies under this tick: INPUT_FIRE_LASER held fires once the lock is complete. */
    readonly lastBits: number;
}

/** One ship's laser: the volley it is firing, and for which life. */
interface Laser<P> {
    /** The ship's respawnTick when this was last looked at: a new life stops a volley. */
    life: number;
    /** A volley (more than one laser): the lock it is on, the target ship, bolts left and the next one's tick. */
    volley: { aim: LockView; target: P | undefined; left: number; next: number } | undefined;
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
    /**
     * Ticks owed for time the target was out of the arc or range: up by SNAPSHOT_EVERY each
     * update it is out, down as much (to 0) each update it is in. Past LOCK_GRACE_TICKS the lock
     * is lost. So one long absence loses it after the grace, a brief wobble is forgiven, and a
     * target out more often than in can't be held however short each absence is.
     */
    away: number;
    /**
     * Whether the target was in the arc and range at the last update. Grace keeps a lock while
     * its target wobbles out; a bolt goes only at a target seen.
     */
    seen: boolean;
}

/** Counters for tests and the stats route. */
export interface CombatStats {
    /** Ships whose lock update threw (only a non-finite ship can); their lock is cleared. */
    lockErrors: number;
    /** Bolts fired, and how they came out (#76); `landed` counts effects landed, `kills` ships killed by one. */
    shots: number;
    hits: number;
    rocks: number;
    wide: number;
    landed: number;
    kills: number;
    /** Small rocks broken because a bubble stopped them (#112). */
    rammed: number;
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
 * once per snapshot tick (`update`, after the World has built its ShipGrid), so it begins on a
 * snapshot tick. The lock is the weapons' charge (#111): `since` moves only when a shot uses the
 * lock up (`spend`), to that shot's tick, and the lock starts again from nothing on the same target.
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
    readonly stats: CombatStats = { lockErrors: 0, shots: 0, hits: 0, rocks: 0, wide: 0, landed: 0, kills: 0, rammed: 0 };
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
     * Called when a bolt or a missile decides a rock will break (on `landTick`), once the break is in the
     * field: the World's way to leave a drop (#77). Once per break, however many shots decide it. Set
     * once by whoever owns the Combat.
     */
    onRockBreak: ((index: number, landTick: number, players: Everyone<P>, send: Send<P>) => void) | undefined;
    private readonly lasers = new Map<P, Laser<P>>();
    // Scratch for deciding a bolt.
    private readonly inTheWay: number[] = [];
    private readonly rockAt: Point = { x: 0, y: 0 };

    /**
     * `index` is the World's own asteroid index (the one its tick steps with). `random` rolls the
     * bolts (seeded in tests).
     */
    constructor(private readonly index: NearIndex, private readonly random: () => number = Math.random) {}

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
                lock = { kind: LockKind.None, id: 0, since: 0, target: undefined, away: 0, seen: false };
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

    /** The ship `p`'s lock is on (kind Ship), as of the last update. */
    lockTarget(p: P): P | undefined {
        return this.locks.get(p)?.target as P | undefined;
    }

    /** Whether `p`'s target was in its cone at the last lock update (a lock in grace isn't): only then may it be shot at. */
    seen(p: P): boolean {
        return !!this.locks.get(p)?.seen;
    }

    /** Whether `p` has held its lock `ticks` by tick `t`: LOCK_TICKS (complete, the laser's charge) unless said. */
    locked(p: P, t: number, ticks = LOCK_TICKS): boolean {
        const lock = this.locks.get(p);
        return !!lock && lock.kind !== LockKind.None && t - lock.since >= ticks;
    }

    /**
     * A shot on tick `t` used `p`'s lock up (#111): it starts again from nothing, on the same target,
     * and with the same grace. Its victim sees LOCKING again.
     */
    spend(p: P, t: number): void {
        const lock = this.locks.get(p);
        if (lock && lock.kind !== LockKind.None) lock.since = t;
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

    /**
     * A player left: drop its lock, every lock on it (gone loses a lock at once), and whatever was
     * to land on it. Its own bolts still land: their victims have been told and predict them.
     */
    forget(p: P): void {
        this.locks.delete(p);
        this.history.forget(p);
        for (const lock of this.locks.values()) if (lock.target === p) clear(lock);
        this.lasers.delete(p);
        for (const l of this.lasers.values()) if (l.volley?.target === p) l.volley = undefined;
        for (const list of this.queue.values()) {
            for (let i = list.length - 1; i >= 0; i--) if (list[i].victim === p) list.splice(i, 1);
        }
        this.due.delete(p);
    }

    // --- the laser ---

    /** `p`'s laser; a volley stops if it is on a new life since last looked at. */
    private laser(p: P): Laser<P> {
        let l = this.lasers.get(p);
        if (!l) this.lasers.set(p, (l = { life: p.ship.respawnTick, volley: undefined }));
        if (l.life !== p.ship.respawnTick) {
            // Died (respawnTick moves to the respawn) or came back: a volley stops.
            l.life = p.ship.respawnTick;
            l.volley = undefined;
        }
        return l;
    }

    /**
     * After every ship has stepped tick `t`: fire. A live, unprotected ship holding INPUT_FIRE_LASER
     * with a complete lock fires its first bolt now, which uses the lock up (`spend`, #111: the lock
     * is the charge), and the rest of its volley LASER_VOLLEY_TICKS apart (one per `lasers`), each
     * rolled on its own as it goes, on the lock as it starts again. A bolt goes only at a target in
     * the arc and range at the last update: while grace holds a lock on one out of it, Q held and
     * the volley wait. A volley stops if the shooter dies, its lock is lost, or its target dies,
     * leaves or is protected.
     */
    fire(players: Everyone<P>, t: number, send: Send<P>): void {
        for (const p of players.values()) {
            const s = p.ship;
            if (!s.alive || s.shielded) continue;
            const l = this.laser(p);
            if (l.volley) {
                if (t < l.volley.next) continue;
                const v = l.volley;
                const held = this.locks.get(p);
                if (!held || held.kind !== v.aim.kind || held.id !== v.aim.id || held.since !== v.aim.since) {
                    l.volley = undefined; // the lock it was fired on is gone: so is the rest of it
                    continue;
                }
                if (!held.seen) continue; // out of the cone: it waits while the lock holds
                const bolt = this.decide(p, v.aim, v.target, t);
                if (!bolt) {
                    l.volley = undefined;
                    continue;
                }
                this.shoot(p, bolt, t, players, send);
                if (--v.left > 0) v.next = t + LASER_VOLLEY_TICKS;
                else l.volley = undefined;
                continue;
            }
            if (!(p.lastBits & INPUT_FIRE_LASER) || !this.locked(p, t)) continue;
            const lock = this.locks.get(p)!;
            if (!lock.seen) continue; // grace holds the lock, not the aim: Q held fires once it is back in the cone
            const target = lock.target as P | undefined;
            // The volley follows the lock as it starts again from this shot (`spend`): losing that stops it.
            const aim: LockView = { kind: lock.kind, id: lock.id, since: t };
            const bolt = this.decide(p, aim, target, t);
            if (!bolt) continue; // the target can't be shot right now; Q held fires once it can
            this.spend(p, t);
            this.shoot(p, bolt, t, players, send);
            if (s.lasers > 1) l.volley = { aim, target, left: s.lasers - 1, next: t + LASER_VOLLEY_TICKS };
        }
    }

    /**
     * Roll one bolt from `shooter` at `aim` on tick `t`, or undefined if the target can't be shot (a
     * ship dead, gone or protected; a rock gone or already taken). Rocks in the way are counted from
     * where things are at `t` (`rocksInTheWay`), n of them: the bolt gets past them all with chance
     * LASER_PASS^n, else one of them, picked at random, takes it. Past the rocks it hits with
     * LASER_ACCURACY, else it flies wide. Changes nothing: `shoot` sends and queues it.
     */
    decide(shooter: P, aim: LockView, target: P | undefined, t: number): Bolt<P> | undefined {
        let tx: number;
        let ty: number;
        if (aim.kind === LockKind.Ship) {
            // A target that left is cleared from every lock and volley (`forget`), so it is never here.
            if (!target || !lockable(target)) return undefined;
            tx = target.ship.x;
            ty = target.ship.y;
        } else {
            if (rockTaken(this.index.field, aim.id, t)) return undefined;
            asteroidAt(this.index.field, aim.id, t, this.rockAt);
            tx = this.rockAt.x;
            ty = this.rockAt.y;
        }
        const s = shooter.ship;
        const skip = aim.kind === LockKind.Rock ? aim.id : -1;
        const n = rocksInTheWay(this.index, t, s.x, s.y, tx, ty, this.inTheWay, skip);
        let pass = 1;
        for (let i = 0; i < n; i++) pass *= LASER_PASS;
        if (n > 0 && this.random() >= pass) {
            const rock = this.inTheWay[Math.min(n - 1, Math.floor(this.random() * n))];
            return { aim, target, result: ShotResult.Rock, struck: rock };
        }
        if (this.random() >= LASER_ACCURACY) return { aim, target, result: ShotResult.Wide, struck: 0 };
        if (aim.kind === LockKind.Rock) return { aim, target: undefined, result: ShotResult.Rock, struck: aim.id };
        return { aim, target, result: ShotResult.Ship, struck: target!.id };
    }

    // --- landings ---

    /** Queue `effect` to land on `p` on tick `tick` (later than the current one). */
    private schedule(p: P, tick: number, effect: Effect): void {
        let list = this.queue.get(tick);
        if (!list) this.queue.set(tick, (list = []));
        list.push({ victim: p, effect });
    }

    /**
     * A hit that can't be telegraphed (a missile's Pierce, #79): queued to land on `p` on `tick`, the
     * next one, and told to nobody. The snapshot after shows the death, as a correction.
     */
    strike(p: P, tick: number, effect: Effect): void {
        this.schedule(p, tick, effect);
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
        // The same break twice on one tick (two bolts, or a bolt and a missile) is still a hit on the
        // rock (breakRock says yes), but only the first leaves a drop.
        const fresh = result === ShotResult.Rock && !rockTaken(this.index.field, struck, landTick);
        if (result === ShotResult.Rock && !breakRock(this.index.field, struck, landTick)) {
            // Already gone or taken by an earlier bolt: this one flies on, wide.
            result = ShotResult.Wide;
            struck = 0;
        }
        if (fresh) this.onRockBreak?.(struck, landTick, players, send);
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

    /**
     * A ship's bubble stopped rock `index` on tick `t` (#112): the rock breaks TELEGRAPH_TICKS later, told to
     * everyone now like a bolt's break, so every prediction has it in time; the ship that touched it is
     * immune to it until then (`ShipState.rammed`). It leaves no drop and pays nobody: ramming is no way to
     * farm upgrades. A rock already due to break (a bolt, a missile, another ship's bubble) keeps that break,
     * and whatever came with it.
     */
    rammed(index: number, t: number, players: Everyone<P>, send: Send<P>): void {
        const tick = t + TELEGRAPH_TICKS;
        if (rockTaken(this.index.field, index, tick) || !breakRock(this.index.field, index, tick)) return;
        this.stats.rammed++;
        const broke = encodeRockBroken([{ index, tick }]);
        for (const p of players.values()) send(p, broke);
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

/** Count this update into the lock's `away`; whether it is kept. */
function keep(lock: Lock, seen: boolean): boolean {
    lock.seen = seen;
    lock.away = seen ? Math.max(0, lock.away - SNAPSHOT_EVERY) : lock.away + SNAPSHOT_EVERY;
    return lock.away <= LOCK_GRACE_TICKS;
}

function clear(lock: Lock): void {
    lock.kind = LockKind.None;
    lock.id = 0;
    lock.since = 0;
    lock.target = undefined;
    lock.away = 0;
    lock.seen = false;
}

function start(lock: Lock, kind: LockKind, id: number, target: Fighter | undefined, t: number): void {
    lock.kind = kind;
    lock.id = id;
    lock.since = t;
    lock.target = target;
    lock.away = 0;
    lock.seen = true;
}
