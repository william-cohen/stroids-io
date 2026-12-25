/**
 * A real armed fight, judged on what each client draws (from #90's attack, with #86 and #87). The real
 * World with its 16 bots, every bot armed with three lasers, a bubble and the launcher (again at
 * every life), and six real client Sessions wandering in one crowd with Q and E held, armed the same
 * (through telegraphed Effects, as the dev loadout is). Drops come from rocks and kills as in play.
 *
 * A referee also launches a missile every REFEREE ms (500) at a random live person, from 250 to 600
 * away. CI runs one world for 120 s at each latency; `WORLDS=1,2,3 FIGHT_SECONDS=300` is the attack's
 * size, and REFEREE=0 leaves the missiles to the fight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShip, EffectKind, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, Upgrade, type ShipState } from '@stroids/shared';
import type { Combat, Send } from '../src/Combat';
import type { Missiles } from '../src/Missiles';
import { startSim, type NetOptions, type SimClient } from './netsim';
import { scoreShown, sumShown, watchShown, type Shown } from './shownDeaths';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number; loadout?: number[]; ws?: WebSocket }
interface Inside {
    players: Map<WebSocket, WP>; bots: Set<WP>; missiles: Missiles<WP>; combat: Combat<WP>; tick: number; trySendTo: Send<WP>;
    step(t: number): void;
}

const ARMS = [Upgrade.Laser, Upgrade.Laser, Upgrade.Bubble, Upgrade.Missile];

/** Of `c`'s deaths to a missile between `from` and `to`: how many, and how many were drawn late. */
function missileHits(c: SimClient, j: Shown, from: number, to: number) {
    const server = new Set(c.session.serverDeaths);
    const hits = c.session.missileDeaths.map((d) => d.tick).filter((t) => t > from && t <= to && server.has(t));
    const late = hits.filter((t) => !j.shown.some((s) => s.tick === t)).length;
    return { hits: hits.length, late };
}

async function fight(net: NetOptions, opts: { seconds: number; worldSeed: number; referee?: number }) {
    const players = 6;
    const sim = await startSim({ bots: 16, seed: opts.worldSeed });
    const w = sim.world as unknown as Inside;
    // Bots: armed at every life, straight on the server's ship (a bot has no prediction to keep exact).
    const step = w.step.bind(w);
    w.step = (t: number) => {
        for (const b of w.bots) {
            if (b.ship.alive && !b.ship.missile) {
                b.ship.lasers = 3;
                b.ship.missile = true;
                b.ship.bubble = true;
                b.ship.bubbleReadyTick = 0;
            }
        }
        step(t);
    };
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 20 + i }));
    const drawn = cs.map(watchShown);
    cs.forEach((c, i) => sim.wander(c, 300 + i));
    // Q and E held, always.
    cs.forEach((c) => {
        const frame = c.session.frame.bind(c.session);
        c.session.frame = (now, dt, bits, pose) => frame(now, dt, bits | INPUT_FIRE_LASER | INPUT_FIRE_MISSILE, pose);
    });
    await sim.run(3000);
    // One crowd: everyone within 600 of the middle, as a fight would be.
    cs.forEach((c, i) => sim.place(c, 5000 + 500 * Math.cos(i * 1.1), 5000 + 500 * Math.sin(i * 1.1)));
    for (const p of w.players.values()) {
        p.loadout = ARMS;
        for (const u of ARMS) w.combat.telegraph(p, w.tick + 20, { kind: EffectKind.Upgrade, value: u }, w.trySendTo);
    }
    await sim.run(2000);
    const from = sim.stats().tick;
    // From here: placing the clients (sim.place, which their prediction can't know of) mispredicts.
    const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
    let refTimer: ReturnType<typeof setInterval> | undefined;
    if (opts.referee) {
        let a = 12345 + opts.worldSeed;
        const random = () => { a = (a * 1103515245 + 12345) >>> 0; return a / 4294967296; };
        const launcher = { id: 65000, ship: createShip(0, 0), visible: new Set(), lastBits: 0 } as unknown as WP;
        refTimer = setInterval(() => {
            const live = [...w.players.values()].filter((q) => q.ship.alive && !q.ship.shielded);
            if (!live.length) return;
            const b = live[Math.floor(random() * live.length)];
            const ang = random() * 2 * Math.PI;
            const d = 250 + random() * 350;
            launcher.ship.x = Math.fround(Math.min(10000, Math.max(0, b.ship.x + d * Math.cos(ang))));
            launcher.ship.y = Math.fround(Math.min(10000, Math.max(0, b.ship.y + d * Math.sin(ang))));
            launcher.ship.angle = (Math.round(Math.atan2(b.ship.y - launcher.ship.y, b.ship.x - launcher.ship.x) / (2 * Math.PI) * 4096) + 4096) & 4095;
            w.missiles.launch(launcher, b, w.tick);
        }, opts.referee);
    }
    await sim.run(opts.seconds * 1000);
    if (refTimer) clearInterval(refTimer);
    const stats = sim.stats();
    const screen = sumShown(cs.map((c, i) => scoreShown(c, drawn[i], from, c.session.latest!.tick)));
    const mh = cs.map((c, i) => missileHits(c, drawn[i], from, c.session.latest!.tick));
    return {
        net: `${net.lagMs}/${net.jitterMs}`, worldSeed: opts.worldSeed, ticks: stats.tick - from,
        fired: w.missiles.stats.fired, missileShips: w.missiles.stats.ships, kills: stats.kills,
        missileHits: mh.reduce((a, x) => a + x.hits, 0), missileHitsLate: mh.reduce((a, x) => a + x.late, 0),
        screen, lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
    };
}

const NETS: NetOptions[] = [
    { lagMs: 0, jitterMs: 0 },
    { lagMs: 100, jitterMs: 20 },
    { lagMs: 200, jitterMs: 30 },
    { lagMs: 300, jitterMs: 60 },
];
const WORLDS = (process.env.WORLDS ?? '1').split(',').map(Number);
const SECONDS = Number(process.env.FIGHT_SECONDS ?? 120);
const REFEREE = Number(process.env.REFEREE ?? 500) || undefined;

describe('a real armed fight, judged on what each client draws', () => {
    for (const worldSeed of WORLDS) {
        it.for(NETS)(`world ${worldSeed} at $lagMs ms: no death taken back, none early, none later than the lead`, { timeout: 600_000 }, async (net) => {
            const r = await fight(net, { worldSeed, seconds: SECONDS, referee: REFEREE });
            process.stdout.write(`FIGHT ${JSON.stringify(r)}\n`);
            expect(r.screen.server).toBeGreaterThan(20);
            expect(r.screen.takenBack).toBe(0);
            expect(r.screen.phantom).toBe(0);
            expect(r.screen.early).toBe(0);
            expect(r.screen.overLead).toBe(0);
            expect(r.screen.missed).toBe(0);
            expect(r.screen.jumps).toBe(0);
            expect(r.lifeMispredictions).toBe(0);
        });
    }
});
