/**
 * The shield bubble over the simulated network (#78): every ship owns one, and a referee makes the
 * real World fire decided bolts at them (single shots, volleys 5 ticks apart, two shooters on one
 * tick). The bubble pops and recharges inside `stepPlayer`, so each client's prediction, which
 * hears of every landing 15 ticks ahead, must agree with the server on every death and on every
 * bubble: no phantom deaths, and no correction of `bubbleReadyTick`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUBBLE_RECHARGE_TICKS, LockKind, ShotResult, TICK_RATE, Upgrade, type ShipState } from '@stroids/shared';
import type { Bolt, Combat } from '../src/Combat';
import { startSim, type NetOptions, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside {
    players: Map<WebSocket, WP>;
    combat: Combat<WP>;
    tick: number;
    trySendTo: (p: WP, msg: ArrayBuffer) => void;
    devLoadout: Map<WebSocket, Upgrade[]>;
}

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Every `everyMs` the server fires at a random ship: a single bolt, a volley of 2 or 3 (5 ticks
 * apart, as a ship with 2 or 3 lasers fires) or two shooters' bolts landing together.
 */
function referee(world: unknown, seed: number, everyMs: number) {
    const w = world as Inside;
    const random = rng(seed);
    const fired = { single: 0, volley: 0, pair: 0 };
    const fire = (shooter: WP, target: WP): void => {
        const bolt: Bolt<WP> = { aim: { kind: LockKind.Ship, id: target.id, since: 0 }, target, result: ShotResult.Ship, struck: target.id };
        w.combat.shoot(shooter, bolt, w.tick, w.players, w.trySendTo);
    };
    const liveSet = () => [...w.players.values()].filter((q) => q.ship.alive && !q.ship.shielded);
    const timer = setInterval(() => {
        const live = liveSet();
        if (live.length < 3) return;
        const shooter = live[Math.floor(random() * live.length)];
        const others = live.filter((q) => q !== shooter);
        const target = others[Math.floor(random() * others.length)];
        const roll = random();
        if (roll < 0.4) {
            fired.single++;
            fire(shooter, target);
        } else if (roll < 0.7) {
            fired.volley++;
            const n = 2 + Math.floor(random() * 2);
            for (let i = 0; i < n; i++) setTimeout(() => { if (shooter.ship.alive && target.ship.alive) fire(shooter, target); }, i * 5 * (1000 / TICK_RATE));
        } else {
            fired.pair++;
            const second = others.filter((q) => q !== target)[Math.floor(random() * (others.length - 1))];
            fire(shooter, target);
            fire(second, target);
        }
    }, everyMs);
    return { fired, stop: () => clearInterval(timer) };
}

/** Deaths predicted against the server's, for one client, after `fromTick`. */
function tally(c: SimClient, fromTick: number) {
    const last = c.session.latest!.tick;
    const inRange = (t: number) => t > fromTick && t <= last;
    const s = new Set(c.session.serverDeaths.filter(inRange));
    const p = new Set(c.session.predictor.predictedDeaths.filter(inRange));
    const h = new Set(c.session.predictor.heldDeaths);
    const l = new Set(c.session.predictor.lateDeaths);
    let missed = 0, phantom = 0, held = 0, late = 0;
    for (const t of s) if (!p.has(t)) h.has(t) ? held++ : l.has(t) ? late++ : missed++;
    for (const t of p) if (!s.has(t)) phantom++;
    return { server: s.size, predicted: p.size, missed, phantom, held, late };
}

/** Everyone owns a bubble (the dev loadout, at join and every respawn) and wanders under fire for `seconds`. */
async function fight(net: NetOptions, opts: { players?: number; seconds?: number; seed?: number; everyMs?: number; ignoreLandings?: boolean } = {}) {
    const { players = 6, seconds = 120, seed = 1, everyMs = 1000 } = opts;
    const sim = await startSim();
    const w = sim.world as unknown as Inside;
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i }));
    cs.forEach((c, i) => {
        w.devLoadout.set(c.ws, [Upgrade.Bubble]);
        sim.wander(c, 100 + i + seed * 31);
        if (opts.ignoreLandings) {
            c.session.onShot = () => {};
            c.session.onRockBroken = () => {};
            c.session.onEffect = () => {};
        }
    });
    await sim.run(5000);
    const from = sim.stats().tick;
    const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
    for (const c of cs) c.errors.length = 0;

    // Bubble pops and kills, from the server's own ships: a pop is a new nonzero bubbleReadyTick.
    const lastReady = new Map<WP, number>();
    let pops = 0;
    let rechargedAndPopped = 0;
    const watch = setInterval(() => {
        for (const p of w.players.values()) {
            const r = p.ship.bubble ? p.ship.bubbleReadyTick : 0;
            const before = lastReady.get(p) ?? 0;
            if (r !== 0 && r !== before) {
                pops++;
                if (before !== 0 && r - BUBBLE_RECHARGE_TICKS >= before) rechargedAndPopped++;
            }
            lastReady.set(p, r);
        }
    }, 20);
    const killsBefore = w.combat.stats.kills;
    const ref = referee(sim.world, seed, everyMs);
    await sim.run(seconds * 1000);
    ref.stop();
    await sim.run(1000);
    clearInterval(watch);

    const t = cs.map((c) => tally(c, from));
    const sum = (k: keyof (typeof t)[number]) => t.reduce((a, b) => a + b[k], 0);
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`,
        fired: ref.fired, pops, rechargedAndPopped, kills: w.combat.stats.kills - killsBefore,
        serverDeaths: sum('server'), predictedDeaths: sum('predicted'), missed: sum('missed'), phantom: sum('phantom'),
        held: sum('held'), late: sum('late'),
        lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
        maxError: +Math.max(0, ...cs.flatMap((c) => c.errors)).toFixed(3),
        lateReplays: cs.reduce((a, c) => a + c.session.predictor.lateReplays, 0),
    };
}

describe('the bubble over a simulated network (real World, real client Sessions)', () => {
    it.for([
        { lagMs: 0, jitterMs: 0 },
        { lagMs: 100, jitterMs: 20 },
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 300, jitterMs: 60 },
    ])('pops, recharges and kills are predicted exactly at $lagMs ms lag and $jitterMs ms jitter', { timeout: 120_000 }, async (net) => {
        const r = await fight(net);
        console.log(JSON.stringify(r));
        // The fight is the point: bubbles pop, come back and pop again, and ships still die.
        expect(r.pops).toBeGreaterThan(20);
        expect(r.rechargedAndPopped).toBeGreaterThan(0);
        expect(r.kills).toBeGreaterThan(10);
        expect(r.missed + r.phantom + r.late).toBe(0);
        // No bubble corrections: bubbleReadyTick is part of what a mismatch counts.
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
        expect(r.lateReplays).toBe(0);
    });

    it.for([
        { lagMs: 100, jitterMs: 20 },
        { lagMs: 300, jitterMs: 60 },
    ])('bubbles that recharge and block again are predicted exactly, at $lagMs ms lag (a shot every 3.5 s)', { timeout: 120_000 }, async (net) => {
        const r = await fight(net, { everyMs: 3500, seconds: 300 });
        console.log(JSON.stringify(r));
        expect(r.rechargedAndPopped).toBeGreaterThan(5);
        expect(r.missed + r.phantom + r.late).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
        expect(r.lateReplays).toBe(0);
    });

    it('red: a client that ignores landings mispredicts the bubble (the test can fail)', { timeout: 120_000 }, async () => {
        const r = await fight({ lagMs: 200, jitterMs: 30 }, { ignoreLandings: true });
        console.log(JSON.stringify(r));
        expect(r.lifeMispredictions).toBeGreaterThan(0);
        expect(r.maxError).toBeGreaterThan(0);
    });
});
