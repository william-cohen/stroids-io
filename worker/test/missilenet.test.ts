/**
 * Missiles over the simulated network (#79): the real World and real client Sessions. A referee
 * launches missiles (Missiles.launch) between random wandering ships, and every client's view of its
 * own deaths is checked against the server's: phantom deaths, how late a death shows, and how far
 * short of the victim's ship the missile is drawn at that moment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropKind, INPUT_THRUST, LockKind, MISSILE_RADIUS, MISSILE_SPEED, SHIP_RADIUS, ShotResult, TELEGRAPH_TICKS, createShip, type ShipState } from '@stroids/shared';
import type { Combat, Send } from '../src/Combat';
import type { Drops } from '../src/Drops';
import type { Missiles } from '../src/Missiles';
import { startSim, type NetOptions, type SimClient } from './netsim';
import { scoreShown, sumShown, watchShown } from './shownDeaths';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside {
    players: Map<WebSocket, WP>; missiles: Missiles<WP>; combat: Combat<WP>; drops: Drops<WP>; tick: number; trySendTo: Send<WP>;
}

/**
 * The two shots of #79's attack, on top of the missiles: every second a Shield drop where each ship
 * without a bubble will be in two ticks, so it really picks one up (a Pierce goes through it); and a
 * decided bolt (Combat.shoot, from a ship not in the world) at a missile's target when the missile is
 * 15 ticks of flight from it, so bolt and missile land on it within a few ticks of each other.
 */
function twoShots(world: unknown, opts: { bubbles: boolean; bolts: boolean }) {
    const w = world as Inside;
    const counts = { drops: 0, bolts: 0, throughBubble: 0, together: 0 };
    // Where each shot lands, by ship: to count missiles that met a bubble that was up, and bolt-missile pairs within 3 ticks.
    const pierces: Array<{ id: number; tick: number }> = [];
    const boltLands: Array<{ id: number; tick: number }> = [];
    const pair = (a: { id: number; tick: number }, list: typeof pierces) => {
        if (list.some((b) => b.id === a.id && Math.abs(b.tick - a.tick) <= 3)) counts.together++;
    };
    const strike = w.combat.strike.bind(w.combat);
    w.combat.strike = (p, tick, effect) => {
        if (p.ship.bubble && p.ship.bubbleReadyTick <= tick) counts.throughBubble++;
        const at = { id: p.id, tick };
        pair(at, boltLands);
        pierces.push(at);
        strike(p, tick, effect);
    };
    const boltFrom: WP = { id: 65001, ship: createShip(0, 0), visible: new Set(), lastBits: 0 };
    const bolted = new Set<number>();
    const timer = opts.bubbles ? setInterval(() => {
        for (const p of w.players.values()) {
            if (!p.ship.alive || p.ship.bubble) continue;
            w.drops.make(DropKind.Shield, p.ship.x + 2 * p.ship.vx, p.ship.y + 2 * p.ship.vy, w.tick + 1, w.players, w.trySendTo);
            counts.drops++;
        }
    }, 1000) : undefined;
    if (opts.bolts) {
        const step = w.missiles.step.bind(w.missiles);
        w.missiles.step = (players, t, send) => {
            step(players, t, send);
            for (const m of w.missiles.all()) {
                if (bolted.has(m.id) || !m.target) continue;
                const target = [...w.players.values()].find((q) => q.id === m.target);
                if (!target?.ship.alive) continue;
                const d = Math.hypot(target.ship.x - m.x, target.ship.y - m.y) - SHIP_RADIUS - MISSILE_RADIUS;
                if (d > MISSILE_SPEED * TELEGRAPH_TICKS) continue;
                bolted.add(m.id);
                w.combat.shoot(boltFrom, { aim: { kind: LockKind.Ship, id: target.id, since: 0 }, target, result: ShotResult.Ship, struck: target.id }, t, w.players, w.trySendTo);
                counts.bolts++;
                const at = { id: target.id, tick: t + TELEGRAPH_TICKS };
                pair(at, pierces);
                boltLands.push(at);
            }
        };
    }
    return { counts, stop: () => clearInterval(timer) };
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
 * Every `everyMs`, launch a missile at a random live ship from a launcher 250 to 600 away (the lock's
 * range), aimed at it: a shooter that isn't in the world (id 65000), so none of the ships has to fly
 * into place, and nothing but the missile is new to any client.
 */
function referee(world: unknown, seed: number, everyMs: number) {
    const w = world as Inside;
    const random = rng(seed);
    const launcher: WP = { id: 65000, ship: createShip(0, 0), visible: new Set(), lastBits: 0 };
    const timer = setInterval(() => {
        const live = [...w.players.values()].filter((q) => q.ship.alive && !q.ship.shielded);
        if (!live.length) return;
        const b = live[Math.floor(random() * live.length)];
        const a = random() * 2 * Math.PI;
        const d = 250 + random() * 350;
        launcher.ship.x = Math.fround(Math.min(10000, Math.max(0, b.ship.x + d * Math.cos(a))));
        launcher.ship.y = Math.fround(Math.min(10000, Math.max(0, b.ship.y + d * Math.sin(a))));
        launcher.ship.angle = (Math.round(Math.atan2(b.ship.y - launcher.ship.y, b.ship.x - launcher.ship.x) / (2 * Math.PI) * 4096) + 4096) & 4095;
        w.missiles.launch(launcher, b, w.tick);
    }, everyMs);
    return { stop: () => clearInterval(timer) };
}

/** How each death a missile caused showed on its victim's screen. */
interface Shown { tick: number; lateTicks: number; gap: number; ms: number }

/**
 * Watch `c`'s frames. Each frame, the nearest missile drawn chasing us: how far it is from our ship
 * as drawn (centre to centre, less the 26 at which they touch). On the frame where our ship is first
 * drawn dead: that gap as of the last frame a missile was drawn, how many ms before this one that
 * was, and the predicted tick the death shows on.
 */
function watch(c: SimClient) {
    const shown: Array<{ tick: number; at: number; last: Map<number, { gap: number; at: number }> }> = [];
    const frame = c.session.frame.bind(c.session);
    let last = new Map<number, { gap: number; at: number }>();
    c.session.frame = (now, dt, bits, pose) => {
        const wasAlive = pose.alive;
        const r = frame(now, dt, bits, pose);
        if (!r) return r;
        if (wasAlive && !pose.alive) {
            shown.push({ tick: c.session.predictor.tick, at: now, last });
            last = new Map();
        }
        if (pose.alive) {
            for (const m of c.session.missiles) {
                last.set(m.id, { gap: Math.hypot(m.x - pose.x, m.y - pose.y) - SHIP_RADIUS - MISSILE_RADIUS, at: now });
            }
        }
        return r;
    };
    return shown;
}

async function run(net: NetOptions, opts: { seconds?: number; players?: number; seed?: number; bubbles?: boolean; bolts?: boolean } = {}) {
    const { seconds = 60, players = 6, seed = 1, bubbles = false, bolts = false } = opts;
    const sim = await startSim();
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 20 + i }));
    cs.forEach((c, i) => sim.wander(c, 200 + i + seed * 37));
    const shownBy = cs.map(watch);
    const drawn = cs.map(watchShown);
    await sim.run(5000);
    const from = sim.stats().tick;
    const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
    const ref = referee(sim.world, seed, 400);
    const two = twoShots(sim.world, { bubbles, bolts });
    await sim.run(seconds * 1000);
    ref.stop();
    two.stop();
    await sim.run(6000);
    const w = sim.world as unknown as Inside;
    const deaths: Shown[] = [];
    let phantom = 0;
    let moved = 0;
    let missed = 0;
    for (const [i, c] of cs.entries()) {
        const last = c.session.latest!.tick;
        const server = new Set(c.session.serverDeaths.filter((t) => t > from && t <= last));
        const predicted = new Set(c.session.predictor.predictedDeaths.filter((t) => t > from && t <= last));
        const late = new Set(c.session.predictor.lateDeaths);
        // As in the exhaustive model: a death shown with no death on the server near it is a phantom;
        // one shown a few ticks from the server's (a bolt we knew of, behind a missile we didn't) moved.
        for (const t of predicted) {
            if (server.has(t)) continue;
            const near = [...server].filter((s) => Math.abs(s - t) <= TELEGRAPH_TICKS);
            if (!near.length) phantom++;
            else moved = Math.max(moved, Math.min(...near.map((s) => Math.abs(s - t))));
        }
        for (const t of server) if (!predicted.has(t) && !late.has(t) && !c.session.predictor.heldDeaths.includes(t)) missed++;
        for (const { tick: d, id } of c.session.missileDeaths) {
            if (d <= from || d > last || !server.has(d)) continue;
            const s = shownBy[i].find((x) => x.tick >= d && x.tick <= d + 60);
            if (!s) continue;
            // The killer as last drawn: how far from us, and how long before the death showed.
            const k = s.last.get(id);
            deaths.push({ tick: d, lateTicks: s.tick - d, gap: k ? k.gap : Infinity, ms: k ? s.at - k.at : Infinity });
        }
    }
    const screen = sumShown(cs.map((c, i) => scoreShown(c, drawn[i], from, c.session.latest!.tick)));
    const lates = deaths.map((d) => d.lateTicks).sort((a, b) => a - b);
    const gaps = deaths.map((d) => d.gap).filter(Number.isFinite).sort((a, b) => a - b);
    const mss = deaths.map((d) => d.ms).filter(Number.isFinite).sort((a, b) => a - b);
    const q = (xs: number[], p: number) => (xs.length ? +xs[Math.min(xs.length - 1, Math.floor(p * xs.length))].toFixed(1) : NaN);
    return {
        net: `${net.lagMs}/${net.jitterMs}`,
        fired: w.missiles.stats.fired, hitShips: w.missiles.stats.ships, rocks: w.missiles.stats.rocks,
        missileDeaths: deaths.length, phantom, moved, missed,
        lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
        missileMispredictions: cs.reduce((a, c) => a + c.session.predictor.missileMispredictions, 0),
        lateTicks: { median: q(lates, 0.5), p90: q(lates, 0.9), max: lates.at(-1) ?? NaN },
        gap: { median: q(gaps, 0.5), p90: q(gaps, 0.9), max: +(gaps.at(-1) ?? NaN).toFixed(1) },
        /** From the missile's last drawn frame to the death drawn. */
        ms: { median: q(mss, 0.5), p90: q(mss, 0.9), max: +(mss.at(-1) ?? NaN).toFixed(1) },
        noMissileDrawn: deaths.filter((d) => !Number.isFinite(d.gap)).length,
        ...(bubbles || bolts ? { two: two.counts } : {}),
        /** What the clients drew of their own deaths (shownDeaths.ts). */
        screen,
    };
}

/**
 * What the clients drew: no death taken back, none without a server death, none early, and one
 * heard of late shown late by at most the client's lead (how far its prediction ran ahead of the
 * snapshot it had then).
 */
function drawnRight(screen: ReturnType<typeof sumShown>): void {
    expect(screen.takenBack).toBe(0);
    expect(screen.phantom).toBe(0);
    expect(screen.early).toBe(0);
    expect(screen.overLead).toBe(0);
    expect(screen.missed).toBe(0);
    expect(screen.jumps).toBe(0);
}

const NETS: NetOptions[] = [
    { lagMs: 0, jitterMs: 0 },
    { lagMs: 100, jitterMs: 20 },
    { lagMs: 200, jitterMs: 30 },
    { lagMs: 300, jitterMs: 60 },
];

describe('missiles over a simulated network (real World, real client Sessions)', () => {
    it.for(NETS)('a missile chasing us is run forward with our ship: deaths on time, drawn touching, at $lagMs ms', { timeout: 120_000 }, async (net) => {
        const r = await run(net);
        process.stdout.write(`${JSON.stringify(r)}\n`);
        expect(r.missileDeaths).toBeGreaterThan(25);
        expect(r.phantom).toBe(0);
        expect(r.moved).toBe(0);
        expect(r.missed).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        drawnRight(r.screen);
        // Most on the tick itself; a missile fired close by that hits before we hear of it shows late.
        expect(r.lateTicks.median).toBe(0);
        // The killer, as last drawn, touching our ship as drawn (within one tick of its flight).
        expect(r.gap.p90).toBeLessThan(12);
    });

    it.for(NETS)('two shots: missiles through picked-up bubbles, and a bolt landing within a few ticks of a missile, at $lagMs ms', { timeout: 120_000 }, async (net) => {
        const r = await run(net, { bubbles: true, bolts: true });
        process.stdout.write(`${JSON.stringify(r)}\n`);
        expect(r.two!.drops).toBeGreaterThan(0);
        // Fewer bubbles are up when a missile comes since small rocks pop them too (#112): 10 at 300 ms, from 11.
        expect(r.two!.throughBubble).toBeGreaterThan(6);
        expect(r.two!.together).toBeGreaterThan(10);
        expect(r.missileDeaths).toBeGreaterThan(10);
        expect(r.phantom).toBe(0);
        // A bolt we heard of, landing just behind a missile we couldn't run (contested), shows first:
        // late, by at most the client's lead, and never early (drawnRight).
        expect(r.missed).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        drawnRight(r.screen);
    });
});

describe('a third ship takes the missile', () => {
    /**
     * Victim `v` sits still; `c` sits `ahead` units in front of it on the missile's line, so the
     * missile hits c first. v's prediction can't see c ahead of time: if c takes it within a round
     * trip of when it would reach v, v predicts a hit that never comes.
     */
    async function cross(ahead: number) {
        const sim = await startSim({ asteroids: 0 });
        const net = { lagMs: 200, jitterMs: 30 };
        const v = sim.join({ ...net, seed: 1 });
        const c = sim.join({ ...net, seed: 2 });
        await sim.run(3000);
        // Wake both from spawn protection, then park them.
        v.bits = c.bits = INPUT_THRUST;
        await sim.run(1500);
        v.bits = c.bits = 0;
        await sim.run(1500);
        sim.place(v, 5000, 5000);
        sim.place(c, 5000 - ahead, 5000);
        await sim.run(2000);
        const w = sim.world as unknown as Inside;
        const vp = [...w.players.values()].find((p) => p.ship.x === 5000)!;
        const launcher: WP = { id: 65000, ship: createShip(4400, 5000), visible: new Set(), lastBits: 0 };
        w.missiles.launch(launcher, vp, w.tick);
        await sim.run(3000);
        const pv = v.session.predictor;
        return { vAlive: pv.state.alive, cAlive: c.session.predictor.state.alive, vPredictedDeaths: pv.predictedDeaths.length, vServerDeaths: v.session.serverDeaths.length, undone: pv.lifeMispredictions };
    }

    it.for([60, 90, 120, 160, 250])('with the third ship %i units in front of the victim: no phantom death', { timeout: 60_000 }, async (ahead) => {
        const r = await cross(ahead);
        process.stdout.write(`${JSON.stringify({ ahead, ...r })}\n`);
        expect(r.cAlive).toBe(false);
        expect(r.vServerDeaths).toBe(0);
        expect(r.vPredictedDeaths).toBe(0);
        expect(r.undone).toBe(0);
    });
});

describe('fired too close to hear of', () => {
    /**
     * A still victim and a missile launched `range` away (shooter to victim, centre to centre). A hit
     * sooner than the victim's client hears of the launch can't be predicted: it shows late, by about
     * the round trip and buffer less the flight. How late, by range and latency.
     */
    async function close(lagMs: number, range: number) {
        const sim = await startSim({ asteroids: 0 });
        const v = sim.join({ lagMs, jitterMs: 0, seed: 1 });
        await sim.run(3000);
        v.bits = INPUT_THRUST;
        await sim.run(1500);
        v.bits = 0;
        await sim.run(1500);
        sim.place(v, 5000, 5000);
        await sim.run(2000);
        const w = sim.world as unknown as Inside;
        const vp = [...w.players.values()][0];
        const launcher: WP = { id: 65000, ship: createShip(5000 - range, 5000), visible: new Set(), lastBits: 0 };
        w.missiles.launch(launcher, vp, w.tick);
        await sim.run(3000);
        const death = v.session.serverDeaths.at(-1)!;
        const predicted = v.session.predictor.predictedDeaths.includes(death);
        const late = v.session.predictor.lateDeaths.includes(death);
        return { death, predicted, late, phantom: v.session.predictor.predictedDeaths.filter((t) => t !== death).length };
    }

    const RANGES = [60, 100, 125, 150, 175, 200, 250, 300, 400];
    it.for([100, 200, 300])('at %i ms: the range below which a death shows late', { timeout: 120_000 }, async (lagMs) => {
        const rows: string[] = [];
        let onTimeFrom = Infinity;
        for (const range of [...RANGES].reverse()) {
            const r = await close(lagMs, range);
            rows.push(`${range}:${r.predicted ? 'on time' : r.late ? 'late' : '?'}`);
            expect(r.phantom).toBe(0);
            expect(r.predicted || r.late).toBe(true);
            if (r.predicted) onTimeFrom = range;
        }
        process.stdout.write(`${JSON.stringify({ lagMs, rows, onTimeFrom })}\n`);
        // Beyond the round trip's flight, always on time.
        expect(onTimeFrom).toBeLessThanOrEqual(300);
    });
});
