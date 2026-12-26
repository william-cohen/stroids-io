/**
 * Ships that fight (#76): every client steers at the nearest enemy and holds Q, through the real
 * lock, fire and roll, over the simulated network. Deaths predicted against the server's.
 *
 * `FIGHT_WORLDS=100 npx vitest run test/fight.test.ts` runs 100 random worlds per network (the soak
 * for #76's Verification 1); unset, a few fixed ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ANGLE_UNITS, INPUT_FIRE_LASER, Upgrade, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, angleDelta, type ShipState,
} from '@stroids/shared';
import type { Combat } from '../src/Combat';
import { BOT_TARGET } from '../src/bots';
import { startSim, type NetOptions, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; ws?: WebSocket }
interface Inside { players: Map<WebSocket, WP>; everyone: Set<WP>; combat: Combat<never> }

/**
 * Fly at the nearest live enemy (as the server has it: a test brain may cheat to find one) with Q
 * held: turn toward it, thrust while far or facing away, ease off near it.
 */
function brain(c: SimClient, world: unknown) {
    const w = world as Inside;
    return setInterval(() => {
        const me = c.session.predictor.state;
        if (!c.session.predictor.started || !me.alive) { c.bits = 0; return; }
        let best: ShipState | undefined;
        let bestD = Infinity;
        for (const p of w.everyone) {
            if (p.ws === c.ws || !p.ship.alive) continue;
            const d = Math.hypot(p.ship.x - me.x, p.ship.y - me.y);
            if (d < bestD) { bestD = d; best = p.ship; }
        }
        if (!best) { c.bits = INPUT_THRUST; return; }
        const want = Math.round((Math.atan2(best.y - me.y, best.x - me.x) * ANGLE_UNITS) / (2 * Math.PI));
        const off = angleDelta(want, me.angle);
        const turn = off > 30 ? INPUT_RIGHT : off < -30 ? INPUT_LEFT : 0;
        const speed = Math.hypot(me.vx, me.vy);
        const thrust = (bestD > 550 && Math.abs(off) < 300) || speed < 1 ? INPUT_THRUST : 0;
        c.bits = turn | thrust | INPUT_FIRE_LASER;
    }, 50);
}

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

async function fight(net: NetOptions, seed: number | undefined, players = 6, seconds = 60, bots = 0) {
    const sim = await startSim({ seed, bots });
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i }));
    // Three lasers each (the dev loadout, at every spawn): more bolts, so more rocks break near ships.
    const loadouts = (sim.world as unknown as { devLoadout: Map<WebSocket, Upgrade[]> }).devLoadout;
    for (const c of cs) loadouts.set(c.ws, [Upgrade.Laser, Upgrade.Laser]);
    // Start them close, so the fight begins at once; respawns scatter them and they hunt each other.
    cs.forEach((c, i) => setTimeout(() => sim.place(c, 5000 + 300 * Math.cos(i), 5000 + 300 * Math.sin(i)), 1000));
    await sim.run(1500);
    const brains = cs.map((c) => brain(c, sim.world));
    await sim.run(3500);
    const from = sim.stats().tick;
    const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
    for (const c of cs) c.errors.length = 0;
    await sim.run(seconds * 1000);
    brains.forEach(clearInterval);
    await sim.run(1000);
    const t = cs.map((c) => tally(c, from));
    const sum = (k: keyof (typeof t)[number]) => t.reduce((a, b) => a + b[k], 0);
    const st = (sim.world as unknown as Inside).combat.stats;
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`, seed,
        shots: st.shots, hits: st.hits, rocks: st.rocks, wide: st.wide, kills: st.kills,
        serverDeaths: sum('server'), missed: sum('missed'), phantom: sum('phantom'), held: sum('held'), late: sum('late'),
        lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
        maxError: +Math.max(0, ...cs.flatMap((c) => c.errors)).toFixed(3),
        lateReplays: cs.reduce((a, c) => a + c.session.predictor.lateReplays, 0),
    };
}

const NETS: NetOptions[] = [
    { lagMs: 0, jitterMs: 0 },
    { lagMs: 100, jitterMs: 20 },
    { lagMs: 200, jitterMs: 30 },
    { lagMs: 300, jitterMs: 60 },
];
const WORLDS = Number(process.env.FIGHT_WORLDS ?? 0);

describe('ships that fight, over a simulated network (real World, real client Sessions)', () => {
    it.for(NETS)('at $lagMs ms lag and $jitterMs ms jitter, every death is predicted on its tick', { timeout: 120_000 }, async (net) => {
        const r = await fight(net, undefined);
        console.log(JSON.stringify(r));
        expect(r.kills).toBeGreaterThan(10);
        // Rocks broken right by ships are proved in landings.test.ts (a referee aims for them); here they are what the fight gives.
        expect(r.missed + r.phantom + r.late).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
    });

    it.for(NETS)('among the full set of bots that fire back, at $lagMs ms lag and $jitterMs ms jitter, every death is predicted on its tick', { timeout: 120_000 }, async (net) => {
        const r = await fight(net, undefined, 2, 60, BOT_TARGET);
        console.log(JSON.stringify(r));
        expect(r.kills).toBeGreaterThan(10);
        expect(r.serverDeaths).toBeGreaterThan(0);
        expect(r.missed + r.phantom + r.late).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
    });

    it.runIf(WORLDS > 0).for(NETS)('soak: $lagMs ms lag, $jitterMs ms jitter, FIGHT_WORLDS random worlds', { timeout: 3_600_000 }, async (net) => {
        const total = { worlds: 0, shots: 0, hits: 0, rocks: 0, wide: 0, kills: 0, serverDeaths: 0, missed: 0, phantom: 0, held: 0, late: 0, lifeMispredictions: 0, maxError: 0 };
        const bad: unknown[] = [];
        for (let i = 0; i < WORLDS; i++) {
            const seed = crypto.getRandomValues(new Uint32Array(1))[0];
            const r = await fight(net, seed);
            // A sim's World loop and client frames are timers that never stop: clear them, or every later
            // world also runs all the earlier ones.
            vi.clearAllTimers();
            vi.restoreAllMocks();
            total.worlds++;
            for (const k of ['shots', 'hits', 'rocks', 'wide', 'kills', 'serverDeaths', 'missed', 'phantom', 'held', 'late', 'lifeMispredictions'] as const) total[k] += r[k];
            total.maxError = Math.max(total.maxError, r.maxError);
            if (r.missed + r.phantom + r.late + r.lifeMispredictions > 0 || r.maxError > 0) bad.push(r);
        }
        console.log(JSON.stringify({ net: `lag ${net.lagMs} jitter ${net.jitterMs}`, ...total }));
        for (const b of bad) console.log('BAD', JSON.stringify(b));
        expect(bad).toEqual([]);
    });
});
