import {
    DeathCause, EffectKind, LifeEvent, NO_EFFECTS, TOP_ROWS, bubbleUpWith, encodeDied, encodeTop, killingHit, lastStep, makeField, makeNearIndex, spawnShip, stepPlayer,
    type Effect, type InputBits, type NearIndex, type ShipState, type TopRow,
} from '@stroids/shared';

/** The part of a World player that lives and dies. */
export interface Mortal {
    readonly id: number;
    readonly name: string;
    readonly ship: ShipState;
    /** The players this one has in view (sent Enter, not yet Leave). */
    readonly visible: ReadonlySet<Mortal>;
}

/** Everyone in the world, iterable more than once (a Map works). */
export interface Players<P> { values(): Iterable<P> }

export interface LivesStats {
    deaths: number;
    respawns: number;
    /** Times the set of ships in the top 3 changed (an order change alone doesn't count). */
    topChanges: number;
    graceGiven: number;
    lifeErrors: number;
}

/**
 * Deaths, respawns, score and the top 3, for the World's tick loop. The rules themselves are
 * the shared `stepPlayer` (so the client predicts them exactly); this adds what only the
 * server does: telling people about deaths and ranking the ships.
 *
 * Per tick: `step` each player, then `endTick` once.
 */
export class Lives<P extends Mortal> {
    /** The server tick's own asteroid index (the client's drawing and prediction have theirs). */
    readonly index: NearIndex;
    /**
     * The top 3, best first: only players with a score above 0. Ranked once per tick in `endTick`;
     * a tie keeps the earlier order (the one ahead stays ahead), and new ties go by id.
     */
    readonly top: P[] = [];
    /** The top 3 as the snapshot's rows (id, score), best first, made once per tick like `top`. */
    readonly topRows: TopRow[] = [];
    /** Every player with a score above 0, best first, as of the last `endTick`: the order the next one keeps on ties. */
    private ranking: P[] = [];
    /** The ids in the last Top sent to everyone: what every client has names for. */
    private announced: number[] = [];
    private readonly ranks = new Map<P, number>();
    readonly stats: LivesStats = { deaths: 0, respawns: 0, topChanges: 0, graceGiven: 0, lifeErrors: 0 };
    /** This tick's deaths: who, and what killed them (a shooter's id, 0 for a rock). */
    /** The shooter of the last hit that killed (`step` returned Killed). */
    killer = 0;
    private readonly died: Array<{ p: P; killer: number; cause: DeathCause }> = [];

    constructor(seed: number, asteroidCount?: number) {
        this.index = makeNearIndex(makeField(seed, asteroidCount));
    }

    /** Place a new player's ship at a clear point (or at `at`, a dev-only spawn). */
    spawn(p: P, tick: number, at?: { x: number; y: number }): void {
        spawnShip(p.ship, this.index, p.id, tick);
        if (at) {
            p.ship.x = Math.fround(at.x);
            p.ship.y = Math.fround(at.y);
        }
    }

    /**
     * Bring a dead player back at `at` on tick `t`, by a path of its own (a bot's), counted like the
     * respawn inside `step`: every respawn is noted in `respawned`, whoever's it is.
     */
    respawn(p: P, tick: number, at: { x: number; y: number }): void {
        this.spawn(p, tick, at);
        this.respawned(p);
    }

    /** A player came back (in `step`, or by `respawn`): the one place to hang anything that follows a respawn. */
    private respawned(_p: P): void {
        this.stats.respawns++;
    }

    /**
     * Step `p` through tick `t` under `bits`, with the effects landing on it this tick. Returns
     * what happened to its life; a Killed ship's killer is `killer`, the shooter whose hit got
     * through, which isn't the first one if a bubble took it.
     */
    step(p: P, bits: InputBits, t: number, effects: readonly Effect[] = NO_EFFECTS): LifeEvent {
        try {
            // Asked before the step: a kill resets the loadout, and with it the bubble that decided the credit.
            const bubble = effects.length > 0 && bubbleUpWith(p.ship, t, effects);
            const e = stepPlayer(p.ship, bits, t, this.index, p.id, effects);
            if (e === LifeEvent.Died) this.died.push({ p, killer: 0, cause: DeathCause.Rock });
            else if (e === LifeEvent.Killed) {
                // A bubble that stopped a rock this tick (#112) was down when the hits came.
                const hit = killingHit(effects, bubble && lastStep.stopped < 0)!;
                this.killer = hit.value;
                this.died.push({ p, killer: hit.value, cause: hit.kind === EffectKind.Pierce ? DeathCause.Missile : DeathCause.Bolt });
            } else if (e === LifeEvent.Respawned) this.respawned(p);
            return e;
        } catch (err) {
            // Only a non-finite ship can throw here; don't let it stop the other players' step.
            this.stats.lifeErrors++;
            console.error('life step failed', p.id, err);
            return LifeEvent.None;
        }
    }

    /**
     * The loop skipped ticks (a stall): the asteroids jumped ahead and the ships didn't, so a
     * rock may now sit on a ship. Give every live ship grace until it is first clear of rocks.
     */
    skipped(players: Players<P>): void {
        for (const p of players.values()) {
            if (!p.ship.alive) continue;
            p.ship.grace = true;
            this.stats.graceGiven++;
        }
    }

    /** After every player has stepped tick `t`: send Died for this tick's deaths, and rank the ships. */
    endTick(players: Players<P>, t: number, send: (to: P, msg: ArrayBuffer) => void): void {
        if (this.died.length) {
            for (const { p: d, killer, cause } of this.died) {
                this.stats.deaths++;
                const msg = encodeDied({ id: d.id, tick: t, x: d.ship.x, y: d.ship.y, killer, cause });
                for (const p of players.values()) if (p === d || p.visible.has(d)) send(p, msg);
            }
            this.died.length = 0;
        }
        this.rank(players);
        if (!sameSet(this.announced, this.top.map((p) => p.id))) {
            this.announced = this.top.map((p) => p.id);
            this.stats.topChanges++;
            const msg = this.topMessage();
            for (const p of players.values()) send(p, msg);
        }
    }

    /** Rank everyone with a score: highest first, ties by where they stood last time, then by id. */
    private rank(players: Players<P>): void {
        const next: P[] = [];
        for (const p of players.values()) if (p.ship.score > 0) next.push(p);
        const was = this.ranks;
        next.sort((a, b) => b.ship.score - a.ship.score || (was.get(a) ?? Infinity) - (was.get(b) ?? Infinity) || a.id - b.id);
        this.ranking = next;
        this.reindex();
    }

    /** Rebuild `ranks`, `top` and `topRows` from `ranking`. */
    private reindex(): void {
        this.ranks.clear();
        this.ranking.forEach((p, i) => this.ranks.set(p, i + 1));
        this.top.length = 0;
        this.topRows.length = 0;
        for (const p of this.ranking.slice(0, TOP_ROWS)) {
            this.top.push(p);
            this.topRows.push({ id: p.id, score: p.ship.score });
        }
    }

    /**
     * A player left: out of the ranking at once, and out of the top 3 without anyone moving up
     * into it. The next tick picks again and tells everyone if the set changed, so what a Welcome
     * in between names is only ships still here, and a snapshot only names ships already announced.
     */
    forget(p: P): void {
        const at = this.ranking.indexOf(p);
        if (at >= 0) {
            this.ranking.splice(at, 1);
            this.ranks.clear();
            this.ranking.forEach((q, i) => this.ranks.set(q, i + 1));
            const i = this.top.indexOf(p);
            if (i >= 0) {
                this.top.splice(i, 1);
                this.topRows.splice(i, 1);
            }
        }
        const i = this.died.findIndex((d) => d.p === p);
        if (i >= 0) this.died.splice(i, 1);
    }

    /** The Top message for the ships in the top 3 now: sent whenever that set changes, and after each Welcome. */
    topMessage(): ArrayBuffer {
        return encodeTop(this.top.map((p) => ({ id: p.id, name: p.name })));
    }

    /** `p`'s 1-based place among ships with a score as of the last tick, or 0 while its score is 0. */
    rankOf(p: P): number {
        return this.ranks.get(p) ?? 0;
    }
}

function sameSet(a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((p) => b.includes(p));
}
