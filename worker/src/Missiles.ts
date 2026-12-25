import {
    EffectKind, INPUT_FIRE_MISSILE, LockKind, MISSILE_COOLDOWN_TICKS, MISSILE_LIFE_TICKS, MissileEnd, TELEGRAPH_TICKS, VIEW_RADIUS,
    breakRock, rockTaken, encodeMissileGone, encodeRockBroken, launchMissile, moveMissile, outsideWalls, steerMissile, sweepRocks, sweepShip,
    type MissileState, type NearIndex, type RockContact,
} from '@stroids/shared';
import type { Combat, Everyone, Fighter, Send } from './Combat';

/** One missile in flight, with the server's own bookkeeping. */
interface Flying<P> {
    m: MissileState;
    /** The ship it chases; undefined once that ship has died or left. */
    target: P | undefined;
    shooter: P | undefined;
    /** The players whose latest snapshot had it: they hear how it ended. */
    seenBy: Set<P>;
}

/** One ship's launcher: when it is ready, and for which life. */
interface Launcher { readyAt: number; life: number }

/** Counters for tests and the overlay. */
export interface MissileStats { fired: number; ships: number; rocks: number; expired: number; walls: number }

/**
 * Missiles (#79), for the World's tick loop: real objects that fly, home and hit. Each tick, after
 * every ship has flown and fired its laser, `step` flies the missiles already out (turn toward the
 * target, fly, then the first ship or rock the line it flew touched: sim/missile.ts), and `fire`
 * launches new ones, which fly from the next tick.
 *
 * A hit on a ship can't be telegraphed, since where it lands depends on how the victim flies. So it
 * is a Pierce landing on the next tick (Combat.strike), which the bubble doesn't stop, and the victim
 * hears of it as a MissileGone; its prediction has usually shown the hit already. Another ship taking
 * the missile first is what it can't see: the client's MISSILE_CONTEST_RANGE (net/Session.ts) says how
 * that is handled, and its rare wrong death undone. A rock it hits breaks TELEGRAPH_TICKS later,
 * announced at once, like a bolt's, so every prediction meets the same field.
 *
 * Everything here works on Fighters, people or bots alike.
 */
export class Missiles<P extends Fighter> {
    private readonly flying: Array<Flying<P>> = [];
    private readonly launchers = new Map<P, Launcher>();
    private nextId = 1;
    private readonly contact: RockContact = { rock: -1, u: -1 };
    readonly stats: MissileStats = { fired: 0, ships: 0, rocks: 0, expired: 0, walls: 0 };

    constructor(private readonly index: NearIndex, private readonly combat: Combat<P>) {}

    /** `p`'s launcher, ready again if it is on a new life since last looked at. */
    private launcher(p: P): Launcher {
        let l = this.launchers.get(p);
        if (!l) this.launchers.set(p, (l = { readyAt: 0, life: p.ship.respawnTick }));
        if (l.life !== p.ship.respawnTick) {
            l.life = p.ship.respawnTick;
            l.readyAt = 0;
        }
        return l;
    }

    /** The tick `p`'s missile is ready (at or before now: ready, if it has the launcher), for its snapshot. */
    missileReady(p: P): number {
        return this.launcher(p).readyAt;
    }

    /**
     * After every ship has stepped tick `t` (and after `step`): a live, unprotected ship with the
     * launcher, holding INPUT_FIRE_MISSILE with a complete lock on a ship and its launcher ready,
     * fires. The missile starts just ahead of its nose, pointing the way it does, and is ready again
     * MISSILE_COOLDOWN_TICKS later. A lock on a rock fires nothing.
     */
    fire(players: Everyone<P>, t: number): void {
        for (const p of players.values()) {
            const s = p.ship;
            if (!s.alive || s.shielded || !s.missile || !(p.lastBits & INPUT_FIRE_MISSILE)) continue;
            const l = this.launcher(p);
            if (t < l.readyAt || !this.combat.locked(p, t) || this.combat.lockOf(p).kind !== LockKind.Ship) continue;
            // As a bolt (#84): grace holds the lock, not the aim. E held fires once the target is back in the cone.
            if (!this.combat.seen(p)) continue;
            const target = this.combat.lockTarget(p);
            if (!target || !target.ship.alive || target.ship.shielded) continue;
            l.readyAt = t + MISSILE_COOLDOWN_TICKS;
            this.launch(p, target, t);
        }
    }

    /** Launch a missile from `shooter` at `target` on tick `t`, whatever the rules say (`fire` checks them; tests call this). */
    launch(shooter: P, target: P, t: number): MissileState {
        this.stats.fired++;
        const m = launchMissile(this.newId(), shooter.id, shooter.ship, target.id, t);
        this.flying.push({ m, target, shooter, seenBy: new Set() });
        return m;
    }

    /** A u16 id, never 0, not used by a missile in flight. */
    private newId(): number {
        for (;;) {
            const id = this.nextId;
            this.nextId = (this.nextId % 0xffff) + 1;
            if (!this.flying.some((f) => f.m.id === id)) return id;
        }
    }

    /**
     * Fly every missile fired before tick `t` through it, after every ship has flown it. A missile
     * whose target has died loses it and flies straight on. It ends at the first thing its flight
     * touched, a ship (not its shooter, not a dead or spawn-protected one) or a rock, whichever came
     * first along the line, or when it leaves the walls, or at the end of its life.
     */
    step(players: Everyone<P>, t: number, send: Send<P>): void {
        const { flying } = this;
        let w = 0;
        for (let i = 0; i < flying.length; i++) {
            const f = flying[i];
            if (f.m.born < t && this.fly(f, players, t, send)) continue;
            flying[w++] = f;
        }
        flying.length = w;
    }

    /** One missile through tick `t`. Returns true if it ended. */
    private fly(f: Flying<P>, players: Everyone<P>, t: number, send: Send<P>): boolean {
        const { m } = f;
        if (f.target && !f.target.ship.alive) {
            f.target = undefined;
            m.target = 0;
        }
        if (f.target) steerMissile(m, f.target.ship.x, f.target.ship.y);
        const px = m.x;
        const py = m.y;
        moveMissile(m);
        // The first ship the flight touched, then the first rock: the earlier one ends it.
        let ship: P | undefined;
        let shipU = 2;
        for (const p of players.values()) {
            if (p.id === m.shooter || !p.ship.alive || p.ship.shielded) continue;
            const u = sweepShip(px, py, m, p.ship);
            if (u >= 0 && (u < shipU || (u === shipU && p.id < ship!.id))) {
                shipU = u;
                ship = p;
            }
        }
        const rock = sweepRocks(this.index, t, px, py, m, this.contact);
        if (rock.rock >= 0 && rock.u <= shipU) {
            this.stats.rocks++;
            // At the rock, which breaks TELEGRAPH_TICKS from now (unless something else has it already).
            m.x = Math.fround(px + (m.x - px) * rock.u);
            m.y = Math.fround(py + (m.y - py) * rock.u);
            const tick = t + TELEGRAPH_TICKS;
            // A bolt may have decided this same break already, this tick: then it has left the drop.
            const fresh = !rockTaken(this.index.field, rock.rock, tick);
            if (breakRock(this.index.field, rock.rock, tick)) {
                const broke = encodeRockBroken([{ index: rock.rock, tick }]);
                for (const p of players.values()) send(p, broke);
                // A special rock leaves a drop (#77), as one a bolt breaks does.
                if (fresh) this.combat.onRockBreak?.(rock.rock, tick, players, send);
            }
            this.end(f, t, MissileEnd.Rock, rock.rock, players, send);
            return true;
        }
        if (ship) {
            this.stats.ships++;
            m.x = Math.fround(px + (m.x - px) * shipU);
            m.y = Math.fround(py + (m.y - py) * shipU);
            this.combat.strike(ship, t + 1, { kind: EffectKind.Pierce, value: m.shooter });
            this.end(f, t, MissileEnd.Ship, ship.id, players, send);
            return true;
        }
        if (outsideWalls(m.x, m.y)) {
            this.stats.walls++;
            this.end(f, t, MissileEnd.Wall, 0, players, send);
            return true;
        }
        if (t - m.born >= MISSILE_LIFE_TICKS) {
            this.stats.expired++;
            this.end(f, t, MissileEnd.Expired, 0, players, send);
            return true;
        }
        return false;
    }

    /**
     * Tell whoever had the missile in view, its shooter, its target and the ship it struck how it
     * ended. The ship struck may never have had it in a snapshot (fired close by, between two): this is
     * its client's news of the Pierce, before the snapshot that has it dead.
     */
    private end(f: Flying<P>, t: number, why: MissileEnd, struck: number, players: Everyone<P>, send: Send<P>): void {
        const msg = encodeMissileGone({ id: f.m.id, shooter: f.m.shooter, tick: t, x: f.m.x, y: f.m.y, why, struck });
        const hit = why === MissileEnd.Ship ? struck : -1;
        for (const p of players.values()) {
            if (f.seenBy.has(p) || p === f.shooter || p === f.target || p.id === hit) send(p, msg);
        }
    }

    /** Start a snapshot pass: who sees each missile is worked out again (`inView`). */
    beginSnapshots(): void {
        for (const f of this.flying) f.seenBy.clear();
    }

    /** The missiles within VIEW_RADIUS of `p`, into `out` (cleared first), for its snapshot. */
    inView(p: P, out: MissileState[]): MissileState[] {
        out.length = 0;
        const r2 = VIEW_RADIUS * VIEW_RADIUS;
        for (const f of this.flying) {
            const dx = f.m.x - p.ship.x;
            const dy = f.m.y - p.ship.y;
            if (dx * dx + dy * dy > r2) continue;
            f.seenBy.add(p);
            out.push(f.m);
        }
        return out;
    }

    /** The nearest missile chasing `p`, for a bot to run from. */
    chasing(p: P): MissileState | undefined {
        let best: MissileState | undefined;
        let bestD = Infinity;
        for (const f of this.flying) {
            if (f.target !== p) continue;
            const d = (f.m.x - p.ship.x) ** 2 + (f.m.y - p.ship.y) ** 2;
            if (d < bestD) {
                bestD = d;
                best = f.m;
            }
        }
        return best;
    }

    /** How many are flying, for tests and the buffer. */
    get count(): number {
        return this.flying.length;
    }

    /** The missiles flying, for tests. */
    all(): readonly MissileState[] {
        return this.flying.map((f) => f.m);
    }

    /**
     * A player left: its launcher goes, missiles chasing it fly straight on, and its own missiles fly on
     * (their victims may be running from them already), crediting a shooter who is no longer there.
     */
    forget(p: P): void {
        this.launchers.delete(p);
        for (const f of this.flying) {
            if (f.target === p) {
                f.target = undefined;
                f.m.target = 0;
            }
            if (f.shooter === p) f.shooter = undefined;
            f.seenBy.delete(p);
        }
    }
}
