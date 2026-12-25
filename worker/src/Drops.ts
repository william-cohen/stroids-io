import {
    ALL_KINDS, DROP_LIFE_TICKS, DropKind, KILL_DROP_DELAY, PICKUP_RADIUS, TELEGRAPH_TICKS,
    asteroidAt, dropEffect, dropOf, encodeDropTaken, encodeDrops, insideDrop, isSpecial, rollKind,
    type AsteroidField, type Drop, type Point,
} from '@stroids/shared';
import type { Combat, Everyone, Fighter, Send } from './Combat';

/**
 * The kinds a drop from a rock can be right now. Shield (#78) and Missile (#79) join when their PRs
 * merge: until then a drop of one would be worth only its spare points, so they are left out of the
 * roll and the others' odds are shared out in proportion (shared/src/sim/drops.ts rollKind).
 */
export const LIVE_KINDS: readonly DropKind[] = ALL_KINDS.filter((k) => k !== DropKind.Shield && k !== DropKind.Missile);

export interface DropsOptions {
    /** Where the rolls come from: [0, 1). Math.random by default; a test passes a seeded one. */
    rand?: () => number;
    /** The kinds a rock's drop can be (LIVE_KINDS). Tests ask for all of them. */
    kinds?: readonly DropKind[];
}

export interface DropsStats {
    /** Drops made, by where they came from. */
    fromRocks: number;
    fromKills: number;
    /** Drops taken, and let go by expiring. */
    taken: number;
    expired: number;
}

const REACH2 = PICKUP_RADIUS * PICKUP_RADIUS;

/**
 * Drops for the World's tick loop (#77): the ones lying about, who takes them and when they go.
 *
 * - A special rock that a bolt breaks leaves one. The kind is rolled when the bolt is decided and
 *   announced at once: it opens on the tick the rock breaks (`fromRock`).
 * - A ship a weapon kills leaves one of the upgrades it had (`fromKill`), opening KILL_DROP_DELAY
 *   after the kill.
 * - Announcing a drop before it opens means every client has it before its own prediction reaches
 *   the opening tick (up to about 350 ms of round trip), so a player far from the server isn't the
 *   last to see a drop they could have reached first.
 * - Each tick (`step`) an open drop goes to the live ship within PICKUP_RADIUS: the nearest, or the
 *   lower id if two are equally near. Positions are the server's tick, which are the ticks every
 *   client's own ship was stepped at, so who got there first doesn't depend on lag. A claim is
 *   told to everyone (DropTaken); the upgrade lands on the claimer TELEGRAPH_TICKS later as an
 *   Effect (Combat.telegraph), which is what keeps thrusters predicted. A ship that dies
 *   before it lands loses it: a dead ship ignores effects.
 *
 * Drops are few (at most a few a minute per fight), so everything here is told to everyone.
 */
export class Drops<P extends Fighter> {
    private readonly live: Drop[] = [];
    private nextId = 1;
    private readonly rand: () => number;
    private readonly kinds: readonly DropKind[];
    private readonly at: Point = { x: 0, y: 0 };
    readonly stats: DropsStats = { fromRocks: 0, fromKills: 0, taken: 0, expired: 0 };

    constructor(private readonly combat: Combat<P>, opts: DropsOptions = {}) {
        this.rand = opts.rand ?? Math.random;
        this.kinds = opts.kinds ?? LIVE_KINDS;
    }

    /** The drops that are still there, oldest first. */
    get list(): readonly Drop[] {
        return this.live;
    }

    /**
     * Rock `index` is going to break on `landTick`. If it is a special one, a drop is rolled where it
     * will be then, and announced now to everyone.
     */
    fromRock(field: AsteroidField, index: number, landTick: number, players: Everyone<P>, send: Send<P>): Drop | undefined {
        if (!isSpecial(index)) return undefined;
        asteroidAt(field, index, landTick, this.at);
        this.stats.fromRocks++;
        return this.make(rollKind(this.rand, this.kinds), this.at.x, this.at.y, landTick, players, send);
    }

    /**
     * A weapon killed a ship at (x, y) on tick `t`, and `held` is what it had (heldUpgrades, as it
     * was just before the kill): one piece of it, chosen at random, is left as a drop. Nothing if it had none.
     */
    fromKill(x: number, y: number, held: readonly number[], t: number, players: Everyone<P>, send: Send<P>): Drop | undefined {
        if (held.length === 0) return undefined;
        const kind = dropOf(held[Math.min(held.length - 1, Math.floor(this.rand() * held.length))]);
        if (!kind) return undefined;
        this.stats.fromKills++;
        return this.make(kind, x, y, t + KILL_DROP_DELAY, players, send);
    }

    /** A drop of `kind` at (x, y) that opens on `openTick` (for tests, and what `fromRock` and `fromKill` make). */
    make(kind: DropKind, x: number, y: number, openTick: number, players: Everyone<P>, send: Send<P>): Drop {
        const drop: Drop = {
            id: this.freeId(), kind, x: Math.fround(insideDrop(x)), y: Math.fround(insideDrop(y)), openTick, expiryTick: openTick + DROP_LIFE_TICKS,
        };
        this.live.push(drop);
        const msg = encodeDrops([drop]);
        for (const p of players.values()) send(p, msg);
        return drop;
    }

    /** The next id: a u16, 0 is nobody, skipping any still lying about. */
    private freeId(): number {
        for (;;) {
            const id = this.nextId;
            this.nextId = (id % 0xffff) + 1;
            if (!this.live.some((d) => d.id === id)) return id;
        }
    }

    /**
     * Run tick `t`, after every ship has stepped it: drops past their expiry go, and each open one
     * goes to the live ship within reach, if any.
     */
    step(t: number, players: Everyone<P>, send: Send<P>): void {
        const { live } = this;
        if (live.length === 0) return;
        for (let i = 0; i < live.length;) {
            const d = live[i];
            if (t >= d.expiryTick) {
                live.splice(i, 1);
                this.stats.expired++;
                continue;
            }
            const taker = t >= d.openTick ? this.nearest(d, players) : undefined;
            if (!taker) {
                i++;
                continue;
            }
            live.splice(i, 1);
            this.stats.taken++;
            this.combat.telegraph(taker, t + TELEGRAPH_TICKS, dropEffect(d.kind), send);
            const msg = encodeDropTaken({ id: d.id, ship: taker.id, tick: t });
            for (const p of players.values()) send(p, msg);
        }
    }

    /** The live ship within reach of `d`: the nearest, and of two as near the lower id. */
    private nearest(d: Drop, players: Everyone<P>): P | undefined {
        let best: P | undefined;
        let bestD2 = Infinity;
        for (const p of players.values()) {
            const s = p.ship;
            if (!s.alive) continue;
            const dx = s.x - d.x;
            const dy = s.y - d.y;
            const d2 = dx * dx + dy * dy;
            if (d2 > REACH2) continue;
            if (d2 < bestD2 || (d2 === bestD2 && p.id < best!.id)) {
                best = p;
                bestD2 = d2;
            }
        }
        return best;
    }

    /** The Drops a newcomer gets after Welcome: every drop still there, open or not yet. Undefined if none. */
    listMessage(): ArrayBuffer | undefined {
        return this.live.length ? encodeDrops(this.live) : undefined;
    }
}
