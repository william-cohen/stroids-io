/**
 * Effects at a tick (#76), proved over the simulated network before anything fires: a referee makes
 * the real World shoot decided bolts (Combat.shoot) between random ships, some killing, some breaking
 * a rock just ahead of the victim, some wide, and every client's prediction is checked against the
 * server's deaths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    LockKind, ShotResult, Upgrade, asteroidAt, asteroidsNear, rockGone, rockTaken,
    type AsteroidField, type NearIndex, type Point, type ShipState,
} from '@stroids/shared';
import type { Bolt, Combat } from '../src/Combat';
import { devLoadoutFrom } from '../src/World';
import { startSim, type NetOptions, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside {
    players: Map<WebSocket, WP>;
    combat: Combat<WP>;
    lives: { index: NearIndex };
    tick: number;
    trySendTo: (p: WP, msg: ArrayBuffer) => void;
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
 * Every `everyMs`, the server fires a decided bolt from one live ship at another: a hit, a rock
 * (the one nearest where the victim will be when it lands, so it flies through where that rock was), or wide.
 */
function referee(world: unknown, seed: number, everyMs: number, rocksOnly = false) {
    const w = world as Inside;
    const random = rng(seed);
    const counts = { hit: 0, rock: 0, wide: 0 };
    const p: Point = { x: 0, y: 0 };
    const timer = setInterval(() => {
        const live = [...w.players.values()].filter((q) => q.ship.alive && !q.ship.shielded);
        if (live.length < 2) return;
        const shooter = live[Math.floor(random() * live.length)];
        const others = live.filter((q) => q !== shooter);
        const target = others[Math.floor(random() * others.length)];
        const t = w.tick;
        const roll = random();
        let result: ShotResult = rocksOnly ? ShotResult.Rock : roll < 0.45 ? ShotResult.Ship : roll < 0.8 ? ShotResult.Rock : ShotResult.Wide;
        let struck = result === ShotResult.Ship ? target.id : 0;
        if (result === ShotResult.Rock) {
            // The rock nearest where the target will be in 15 ticks, if it flies on as it is.
            const field: AsteroidField = w.lives.index.field;
            const ax = target.ship.x + target.ship.vx * 15;
            const ay = target.ship.y + target.ship.vy * 15;
            let best = -1;
            let bestD = Infinity;
            asteroidsNear(w.lives.index, t, ax, ay, 600, (i, x, y) => {
                const d = Math.hypot(x - ax, y - ay);
                if (!rockTaken(field, i, t) && d < bestD) { best = i; bestD = d; }
            });
            if (best >= 0) {
                asteroidAt(field, best, t, p);
                struck = best;
            } else result = ShotResult.Wide;
        }
        counts[result === ShotResult.Ship ? 'hit' : result === ShotResult.Rock ? 'rock' : 'wide']++;
        const bolt: Bolt<WP> = { aim: { kind: LockKind.Ship, id: target.id, since: 0 }, target, result, struck };
        w.combat.shoot(shooter, bolt, t, w.players, w.trySendTo);
    }, everyMs);
    return { counts, stop: () => clearInterval(timer) };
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

/** `players` wander for `seconds` under fire; the numbers, summed over clients, after a 5 s warm-up. */
async function fight(net: NetOptions, opts: { players?: number; seconds?: number; seed?: number; ignoreLandings?: boolean } = {}) {
    const { players = 6, seconds = 60, seed = 1 } = opts;
    const sim = await startSim();
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i }));
    cs.forEach((c, i) => sim.wander(c, 100 + i + seed * 31));
    if (opts.ignoreLandings) {
        // The client as it was before #76: it hears of nothing, and only the snapshot tells it.
        for (const c of cs) {
            c.session.onShot = () => {};
            c.session.onRockBroken = () => {};
            c.session.onEffect = () => {};
        }
    }
    await sim.run(5000);
    const from = sim.stats().tick;
    const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
    for (const c of cs) c.errors.length = 0;
    const ref = referee(sim.world, seed, 400);
    await sim.run(seconds * 1000);
    ref.stop();
    await sim.run(1000);
    const t = cs.map((c) => tally(c, from));
    const sum = (k: keyof (typeof t)[number]) => t.reduce((a, b) => a + b[k], 0);
    const combat = (sim.world as unknown as Inside).combat.stats;
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`,
        shots: ref.counts, kills: combat.kills,
        serverDeaths: sum('server'), predictedDeaths: sum('predicted'), missed: sum('missed'), phantom: sum('phantom'),
        held: sum('held'), late: sum('late'),
        lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
        maxError: +Math.max(0, ...cs.flatMap((c) => c.errors)).toFixed(3),
        lateReplays: cs.reduce((a, c) => a + c.session.predictor.lateReplays, 0),
    };
}

describe('effects at a tick, over a simulated network (real World, real client Sessions)', () => {
    it.for([
        { lagMs: 0, jitterMs: 0 },
        { lagMs: 100, jitterMs: 20 },
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 300, jitterMs: 60 },
    ])('bolts that kill and rocks that break by ships are predicted exactly at $lagMs ms lag and $jitterMs ms jitter', { timeout: 120_000 }, async (net) => {
        const r = await fight(net);
        console.log(JSON.stringify(r));
        expect(r.kills).toBeGreaterThan(20);
        expect(r.shots.rock).toBeGreaterThan(20);
        expect(r.missed + r.phantom + r.late).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
        // Every Shot and RockBroken came before its tick was predicted: no replay was needed.
        expect(r.lateReplays).toBe(0);
    });

    it('red: a client that ignores landings until the snapshot mispredicts', { timeout: 120_000 }, async () => {
        const r = await fight({ lagMs: 200, jitterMs: 30 }, { ignoreLandings: true });
        console.log(JSON.stringify(r));
        expect(r.missed + r.phantom).toBeGreaterThan(0);
        expect(r.lifeMispredictions).toBeGreaterThan(0);
        expect(r.maxError).toBeGreaterThan(0);
    });

    it('past the telegraph (400 ms lag, 60 jitter) news can come a tick late: shown late, never wrong', { timeout: 120_000 }, async () => {
        const r = await fight({ lagMs: 400, jitterMs: 60 });
        console.log(JSON.stringify(r));
        expect(r.missed).toBe(0);
        expect(r.phantom).toBeLessThanOrEqual(r.lateReplays);
    });
});

describe('broken rocks agree', () => {
    it('a client that was there, one that joins later and the server see the same field until the rock is back', { timeout: 60_000 }, async () => {
        const sim = await startSim();
        const early = sim.join({ lagMs: 200, jitterMs: 30, seed: 1 });
        const other = sim.join({ lagMs: 100, jitterMs: 20, seed: 3 });
        sim.wander(early, 1);
        sim.wander(other, 2);
        await sim.run(3000);
        const ref = referee(sim.world, 9, 100, true);
        await sim.run(5000);
        ref.stop();
        const w = sim.world as unknown as Inside;
        const field = w.lives.index.field;
        // Some broken, some still to break (decided, not landed yet).
        const now = w.tick;
        const broken = [...Array(field.count).keys()].filter((i) => rockTaken(field, i, now));
        expect(broken.length).toBeGreaterThan(5);
        const late = sim.join({ lagMs: 200, jitterMs: 30, seed: 2 });
        await sim.run(2000);
        const fields = [field, early.session.field!, late.session.field!];
        const until = Math.max(...broken.map((i) => field.backAt[i]));
        for (let t = now; t <= until; t += 3) {
            for (const i of broken) {
                const gone = fields.map((f) => rockGone(f, i, t));
                expect(gone, `rock ${i} tick ${t}`).toEqual([gone[0], gone[0], gone[0]]);
            }
        }
        for (const i of broken) for (const f of fields) expect(f.backAt[i]).toBe(field.backAt[i]);
    });
});

describe('?loadout= (dev only)', () => {
    it('is read only in development, as counts of each upgrade', () => {
        const url = 'http://x/ws?loadout=lasers:3,bubble:1,missile,thrusters:9,nonsense:2';
        expect(devLoadoutFrom({ ENV: 'production' } as never, url)).toBeUndefined();
        expect(devLoadoutFrom({ ENV: 'development' } as never, url)).toEqual([
            Upgrade.Laser, Upgrade.Laser, Upgrade.Bubble, Upgrade.Missile, Upgrade.Thrusters, Upgrade.Thrusters, Upgrade.Thrusters,
        ]);
        expect(devLoadoutFrom({ ENV: 'development' } as never, 'http://x/ws?loadout=lasers:1')).toBeUndefined();
    });

    it('is the ship\'s at join and again at every respawn, telegraphed, so prediction never corrects it', { timeout: 60_000 }, async () => {
        const sim = await startSim();
        const a = sim.join({ lagMs: 200, jitterMs: 30, seed: 1 });
        const b = sim.join({ lagMs: 200, jitterMs: 30, seed: 2 });
        (sim.world as unknown as { devLoadout: Map<WebSocket, Upgrade[]> }).devLoadout.set(a.ws, [Upgrade.Laser, Upgrade.Laser, Upgrade.Bubble]);
        sim.wander(a, 1);
        sim.wander(b, 2);
        await sim.run(5000);
        expect(a.session.predictor.state).toMatchObject({ lasers: 3, bubble: true });
        const mis = a.session.predictor.lifeMispredictions;
        const ref = referee(sim.world, 4, 300);
        await sim.run(40_000);
        ref.stop();
        await sim.run(4000);
        const respawns = a.session.serverDeaths.length;
        expect(respawns).toBeGreaterThan(2);
        expect(a.session.predictor.lifeMispredictions - mis).toBe(0);
        const live = a.session.predictor.state;
        if (live.alive) expect(live).toMatchObject({ lasers: 3, bubble: true });
    });
});
