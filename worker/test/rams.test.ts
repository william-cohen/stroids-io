/**
 * A shield stops a small asteroid (#112), over the simulated network: the real World and real client
 * Sessions. Every ship owns a bubble (the dev loadout, at join and each respawn) and, while it is up, flies
 * at the small rocks near a meeting point that slowly circles the world, so the ships ram the same rocks
 * close together. The bubble stops the rock in `stepPlayer` on the tick of the touch (each client predicts
 * its own ship exactly), the rammer is immune to that rock while its bubble is down, and the server breaks
 * the rock TELEGRAPH_TICKS later, told to everyone like a bolt's break. So: no phantom deaths, no missed
 * ones, no correction for the rammer or the ships near it.
 *
 * `RAM_WORLDS=40 RAM_SECONDS=90 npx vitest run test/rams.test.ts` soaks over many fresh worlds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ANGLE_UNITS, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, TELEGRAPH_TICKS, Upgrade, angleDelta, asteroidAt, isSmallRock, rockGone,
    type Point, type ShipState,
} from '@stroids/shared';
import type { Combat } from '../src/Combat';
import { startSim, type NetOptions, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside {
    players: Map<WebSocket, WP>;
    combat: Combat<WP>;
    tick: number;
    devLoadout: Map<WebSocket, Upgrade[]>;
}

const WORLDS = Number(process.env.RAM_WORLDS ?? 2);
const SECONDS = Number(process.env.RAM_SECONDS ?? 120);
/** How close another ship must be to a ram (world units) to count as near it. */
const NEAR = 400;

/** The meeting point at `ms` into the run: a circle round the middle, once every 2 minutes. */
function meeting(ms: number): Point {
    const a = (ms / 120_000) * 2 * Math.PI;
    return { x: GAME_SIZE / 2 + 2500 * Math.cos(a), y: GAME_SIZE / 2 + 2500 * Math.sin(a) };
}

/**
 * Fly `c` at small rocks while its bubble is up: the nearest small one within 600 of the meeting point (or
 * the nearest to us), nose first, thrusting when it faces it. While the bubble is down, drift and turn.
 */
function ramDriver(c: SimClient, startMs: number) {
    const p: Point = { x: 0, y: 0 };
    return setInterval(() => {
        const pr = c.session.predictor;
        const f = c.session.field;
        const s = pr.state;
        if (!f || !pr.started) return;
        const tick = pr.tick;
        if (!s.bubble || tick < s.bubbleReadyTick) {
            c.bits = (tick >> 4) % 3 === 0 ? INPUT_THRUST | INPUT_LEFT : 0;
            return;
        }
        const m = meeting(Date.now() - startMs);
        let best = -1;
        let bestD = Infinity;
        let mine = -1;
        let mineD = Infinity;
        for (let i = 0; i < f.count; i++) {
            if (!isSmallRock(f, i) || rockGone(f, i, tick)) continue;
            asteroidAt(f, i, tick, p);
            if (p.x < 0 || p.x > GAME_SIZE || p.y < 0 || p.y > GAME_SIZE) continue;
            const dm = Math.hypot(p.x - m.x, p.y - m.y);
            const ds = Math.hypot(p.x - s.x, p.y - s.y);
            if (dm < 600 && ds < bestD) { best = i; bestD = ds; }
            if (ds < mineD) { mine = i; mineD = ds; }
        }
        const rock = best >= 0 ? best : mine;
        if (rock < 0) return;
        // Aim a few ticks ahead of the rock, where it will be.
        asteroidAt(f, rock, tick + 6, p);
        const want = (Math.atan2(p.y - s.y, p.x - s.x) / (2 * Math.PI)) * ANGLE_UNITS;
        const d = angleDelta(Math.round(want) & (ANGLE_UNITS - 1), s.angle);
        const turn = d > 40 ? INPUT_RIGHT : d < -40 ? INPUT_LEFT : 0;
        c.bits = (Math.abs(d) < 400 ? INPUT_THRUST : 0) | turn;
    }, 50);
}

/** Deaths predicted against the server's, for one client, after `fromTick` (as in bubble.test.ts). */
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
    return { server: s.size, missed, phantom, held, late };
}

/** One world: `players` rammers for `seconds`, measured after a 5 s settle. */
async function world(net: NetOptions, seed: number, opts: { players?: number; seconds?: number; ignoreBreaks?: boolean } = {}) {
    const { players = 10, seconds = SECONDS } = opts;
    const sim = await startSim({ seed });
    const w = sim.world as unknown as Inside;
    let from = Infinity;
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i + seed * 7 }));
    // Corrections of the turn alone (one turn step, nothing else): a turn input that arrived late, which a soak of
    // many worlds at 300 ms meets now and then (1 in 40 worlds) whatever the rocks do. Counted apart from the rest.
    let turnOnly = 0;
    for (const c of cs) {
        const pr = c.session.predictor as unknown as { frame(t: number): { state: ShipState } | undefined; onSnapshot(s: { tick: number; you: ShipState }): void };
        const onSnapshot = pr.onSnapshot.bind(pr);
        pr.onSnapshot = (snap) => {
            const f = pr.frame(snap.tick);
            if (f) {
                const diff = (Object.keys(snap.you) as Array<keyof ShipState>).filter((k) => f.state[k] !== snap.you[k]);
                if (diff.length === 1 && diff[0] === 'angle' && snap.tick > from) turnOnly++;
            }
            onSnapshot(snap);
        };
        w.devLoadout.set(c.ws, [Upgrade.Bubble]);
        if (opts.ignoreBreaks) c.session.onRockBroken = () => {};
    }
    const startMs = Date.now();
    cs.forEach((c) => ramDriver(c, startMs));
    await sim.run(5000);
    from = sim.stats().tick;
    const before = cs.map((c) => ({ mis: c.session.predictor.lifeMispredictions, corr: c.session.predictor.corrections }));
    for (const c of cs) c.errors.length = 0;

    // Every ram the server decides, with the ships near it then.
    const rams: Array<{ tick: number; rock: number; by: number; near: number }> = [];
    const rammed = w.combat.rammed.bind(w.combat);
    w.combat.rammed = (index, t, everyone, send) => {
        const by = [...w.players.values()].find((p) => p.ship.rammed === index && p.ship.bubbleReadyTick - 150 === t)!;
        let near = 0;
        for (const q of w.players.values()) if (q !== by && q.ship.alive && Math.hypot(q.ship.x - by.ship.x, q.ship.y - by.ship.y) < NEAR) near++;
        rams.push({ tick: t, rock: index, by: by.id, near });
        rammed(index, t, everyone, send);
    };
    await sim.run(seconds * 1000);
    // Let the last snapshots and breaks arrive, then stop this world's clients and timers.
    await sim.run(1000);
    const t = cs.map((c) => tally(c, from));
    const sum = (k: keyof (typeof t)[number]) => t.reduce((a, b) => a + b[k], 0);
    const sameRock = rams.filter((r, i) => rams.some((q, j) => j !== i && q.rock === r.rock && Math.abs(q.tick - r.tick) <= TELEGRAPH_TICKS)).length;
    const out = {
        rams: rams.length, broken: w.combat.stats.rammed, withNear: rams.filter((r) => r.near > 0).length, sameRock,
        serverDeaths: sum('server'), missed: sum('missed'), phantom: sum('phantom'), held: sum('held'), late: sum('late'),
        lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - before[i].mis, 0),
        corrections: cs.reduce((a, c, i) => a + c.session.predictor.corrections - before[i].corr, 0) - turnOnly,
        turnOnly,
        maxError: +Math.max(0, ...cs.flatMap((c) => c.errors)).toFixed(3),
    };
    vi.clearAllTimers();
    return out;
}

type WorldResult = Awaited<ReturnType<typeof world>>;

async function soak(net: NetOptions, worlds = WORLDS) {
    const total = {} as WorldResult;
    for (let i = 0; i < worlds; i++) {
        const r = await world(net, 0x5eed + i * 7919);
        for (const k of Object.keys(r) as Array<keyof WorldResult>) total[k] = k === 'maxError' ? Math.max(total[k] ?? 0, r[k]) : (total[k] ?? 0) + r[k];
    }
    return { net: `${net.lagMs}/${net.jitterMs}`, worlds, ...total };
}

describe('a bubble stops a small rock, over a simulated network (real World, real client Sessions)', () => {
    it.for([
        { lagMs: 0, jitterMs: 0 },
        { lagMs: 100, jitterMs: 20 },
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 300, jitterMs: 60 },
    ])('rams are predicted exactly, for the rammer and the ships near it, at $lagMs ms lag', { timeout: 600_000 }, async (net) => {
        const r = await soak(net);
        process.stdout.write(`${JSON.stringify(r)}\n`);
        // The point is ramming, near each other, sometimes the same rock.
        expect(r.rams).toBeGreaterThan(30 * WORLDS);
        expect(r.withNear).toBeGreaterThan(r.rams / 4);
        expect(r.serverDeaths).toBeGreaterThan(10);
        expect(r.missed + r.phantom + r.late).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        // Nothing corrected but, at 300 ms, the odd late turn (turnOnly): no rock, bubble or death is ever in one.
        expect(r.corrections).toBe(0);
        expect(r.turnOnly).toBeLessThanOrEqual(net.lagMs >= 300 ? WORLDS : 0);
        expect(r.maxError).toBe(0);
    });

    it('red: clients that ignore the breaks die where the server has the rock gone (the test can fail)', { timeout: 300_000 }, async () => {
        let phantom = 0;
        let mis = 0;
        for (let i = 0; i < 3 && phantom + mis === 0; i++) {
            const r = await world({ lagMs: 100, jitterMs: 20 }, 0x5eed + i * 7919, { ignoreBreaks: true });
            process.stdout.write(`${JSON.stringify({ red: true, ...r })}\n`);
            phantom += r.phantom;
            mis += r.lifeMispredictions;
        }
        expect(phantom + mis).toBeGreaterThan(0);
    });
});
