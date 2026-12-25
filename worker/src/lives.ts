import {
    DeathCause, EffectKind, LifeEvent, NO_EFFECTS, bubbleUpWith, encodeDied, encodeLeader, killingHit, makeField, makeNearIndex, spawnShip, stepPlayer,
    type Effect, type InputBits, type NearIndex, type ShipState,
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
    leaderChanges: number;
    graceGiven: number;
    lifeErrors: number;
}

/**
 * Deaths, respawns, score and the leader, for the World's tick loop. The rules themselves are
 * the shared `stepPlayer` (so the client predicts them exactly); this adds what only the
 * server does: telling people about deaths and choosing the leader.
 *
 * Per tick: `step` each player, then `endTick` once.
 */
export class Lives<P extends Mortal> {
    /** The server tick's own asteroid index (the client's drawing and prediction have theirs). */
    readonly index: NearIndex;
    /** The player with the highest score, or undefined while every score is 0. */
    leader: P | undefined;
    readonly stats: LivesStats = { deaths: 0, respawns: 0, leaderChanges: 0, graceGiven: 0, lifeErrors: 0 };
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
                const hit = killingHit(effects, bubble)!;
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

    /** After every player has stepped tick `t`: send Died for this tick's deaths, and update the leader. */
    endTick(players: Players<P>, t: number, send: (to: P, msg: ArrayBuffer) => void): void {
        let best: P | undefined;
        let keep = false;
        for (const p of players.values()) {
            const score = p.ship.score;
            if (score > 0 && (!best || score > best.ship.score)) best = p;
            if (p === this.leader) keep = true;
        }
        if (this.died.length) {
            for (const { p: d, killer, cause } of this.died) {
                this.stats.deaths++;
                const msg = encodeDied({ id: d.id, tick: t, x: d.ship.x, y: d.ship.y, killer, cause });
                for (const p of players.values()) if (p === d || p.visible.has(d)) send(p, msg);
            }
            this.died.length = 0;
        }
        // A tie keeps the current leader, so the lead doesn't flicker between equal scores.
        const leader = this.leader;
        let next = best;
        if (best && keep && leader && leader.ship.score === best.ship.score) next = leader;
        if (next !== leader) {
            this.leader = next;
            this.stats.leaderChanges++;
            const msg = this.leaderMessage();
            for (const p of players.values()) send(p, msg);
        }
    }

    /**
     * A player left. If they led, nobody does until the next tick picks again (which tells
     * everyone), so a Welcome in between never names someone who is gone.
     */
    forget(p: P): void {
        if (this.leader === p) this.leader = undefined;
        const i = this.died.findIndex((d) => d.p === p);
        if (i >= 0) this.died.splice(i, 1);
    }

    /** The Leader message for who leads now: sent on every change, and after each Welcome. */
    leaderMessage(): ArrayBuffer {
        return encodeLeader(this.leader?.id ?? 0, this.leader?.name ?? '');
    }

    get leaderId(): number {
        return this.leader?.id ?? 0;
    }

    get leaderScore(): number {
        return this.leader?.ship.score ?? 0;
    }
}
