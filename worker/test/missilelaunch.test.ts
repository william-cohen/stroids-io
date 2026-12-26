/**
 * Where a shooter sees its own missile just after launch. A shooter flying straight east at a held
 * speed fires at a still target ahead; on the shooter's screen, how far ahead of its ship (as drawn)
 * the missile is drawn 0.25, 0.5 and 1 s after it is fired (the shooter's tick it is fired on, which
 * the server launches it on), and on the server at that tick. Our own missile is drawn at our tick,
 * so where it really is relative to us (#79 follow-up: it was drawn at the interp tick, up to 136
 * behind, and at 150 ms not at all for its first quarter second).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANGLE_UNITS, INPUT_THRUST, TICK_MS, type ShipState } from '@stroids/shared';
import type { Missiles } from '../src/Missiles';
import { startSim } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number; ws?: WebSocket }
interface Inside { players: Map<WebSocket, WP>; missiles: Missiles<WP>; tick: number; addBot(name: string, drive: (t: number) => number, at?: { x: number; y: number }): WP }

const AFTER = [7.5, 15, 30];

/**
 * `speed` held (3 thrusters for more than a bare ship's 17), the target `range` ahead. Each frame from
 * the shot on: where our missile is drawn, and how fast it is drawn moving relative to the world, in
 * units a tick (a jump shows as a burst of speed); and the burst, if it hit.
 */
export async function launchView(lagMs: number, speed: number, range = 6000) {
    const sim = await startSim({ asteroids: 0 });
    const c = sim.join({ lagMs, jitterMs: 0, seed: 1 });
    await sim.run(3000);
    const w = sim.world as unknown as Inside;
    const me = w.players.get(c.ws)!;
    sim.place(c, 2000, 5000);
    me.ship.angle = 0;
    me.ship.shielded = false;
    if (speed > 17) me.ship.thrusters = 3;
    await sim.run(1500);
    // Hold the speed: thrust while slower.
    const hold = setInterval(() => {
        const s = c.session.predictor.state;
        c.bits = Math.hypot(s.vx, s.vy) < speed ? INPUT_THRUST : 0;
    }, 5);
    await sim.run(3000);
    const target = w.addBot('target', () => 0, { x: me.ship.x + range + speed * 45, y: 5000 });
    target.ship.shielded = false;
    await sim.run(500);
    // The server's own: the missile ahead of the shooter, by tick.
    const truth = new Map<number, number>();
    const step = w.missiles.step.bind(w.missiles);
    w.missiles.step = (players, t, send) => {
        step(players, t, send);
        const m = w.missiles.all()[0];
        if (m) truth.set(t, m.x - me.ship.x);
    };
    // Pressed now, on the shooter's tick: the server launches it on that tick, when it gets there.
    const born = Math.floor(c.session.clock.currentTick()) + 1;
    let m: { id: number } = { id: -1 };
    const fire = w.missiles.fire.bind(w.missiles);
    w.missiles.fire = (players, t) => {
        fire(players, t);
        if (t === born) m = w.missiles.launch(me, target, t);
    };
    const seen: Array<{ after: number; drawn: number | undefined; server: number | undefined; shipSpeed: number }> = [];
    let firstDrawn: number | undefined;
    let fastest = 0;
    let last: { x: number; y: number; at: number } | undefined;
    let burst: { x: number; y: number; targetGap: number } | undefined;
    const frame = c.session.frame.bind(c.session);
    c.session.frame = (now, dt, bits, pose) => {
        const r = frame(now, dt, bits, pose);
        const tick = c.session.clock.currentTick();
        const d = c.session.missiles.find((q) => q.id === m.id);
        if (d) {
            firstDrawn ??= tick - born;
            if (last) fastest = Math.max(fastest, Math.hypot(d.x - last.x, d.y - last.y) / ((now - last.at) / TICK_MS));
            last = { x: d.x, y: d.y, at: now };
        }
        c.session.takeBursts((b) => {
            if (b.id !== m.id) return;
            const t = c.session.interp.get(target.id)?.pose;
            burst = { x: b.x, y: b.y, targetGap: t ? Math.round(Math.hypot(b.x - t.x, b.y - t.y)) : NaN };
        });
        for (const k of AFTER) {
            if (tick < born + k || seen.some((s) => s.after === k)) continue;
            const h = (pose.angle * 2 * Math.PI) / ANGLE_UNITS;
            const ahead = d ? (d.x - pose.x) * Math.cos(h) + (d.y - pose.y) * Math.sin(h) : undefined;
            const s = c.session.predictor.state;
            seen.push({ after: k, drawn: ahead === undefined ? undefined : Math.round(ahead), server: undefined, shipSpeed: +Math.hypot(s.vx, s.vy).toFixed(1) });
        }
        return r;
    };
    await sim.run(range < 2000 ? 3000 : 2000);
    clearInterval(hold);
    for (const s of seen) {
        const v = truth.get(born + Math.round(s.after));
        s.server = v === undefined ? undefined : Math.round(v);
    }
    return { lagMs, speed, rows: seen, firstDrawn: firstDrawn === undefined ? undefined : +firstDrawn.toFixed(1), fastest: +fastest.toFixed(1), burst, hit: !target.ship.alive || burst !== undefined };
}

describe('where the shooter sees its own missile after launch', () => {
    const cases: Array<[number, number]> = [];
    for (const lag of [0, 150, 300]) for (const v of [0, 9, 17, 23]) cases.push([lag, v]);
    it.for(cases)('at %i ms, flying at %i a tick: drawn where it is, from the first snapshot of it', { timeout: 60_000 }, async ([lag, v]) => {
        const r = await launchView(lag, v);
        process.stdout.write(`LAUNCH ${JSON.stringify(r)}\n`);
        for (const row of r.rows) {
            if (row.after < r.firstDrawn!) continue;
            expect(row.drawn, `${row.after} ticks`).toBeDefined();
            expect(Math.abs(row.drawn! - row.server!), `${row.after} ticks`).toBeLessThan(15);
        }
        // Drawn as soon as we hear of it: the round trip and a snapshot's wait at most.
        expect(r.firstDrawn!).toBeLessThan(lag / TICK_MS + 4);
        // Never drawn jumping: no faster than its 14 a tick and a little.
        expect(r.fastest).toBeLessThan(20);
    });

    // A target 400 ahead: the missile moves from our tick to the interp tick as it nears it, and bursts on it as drawn.
    it.for([[0, 0], [150, 17], [300, 23]] as Array<[number, number]>)('at %i ms, flying at %i a tick at a target close ahead: no jump, bursts on the target as drawn', { timeout: 60_000 }, async ([lag, v]) => {
        const r = await launchView(lag, v, 400);
        process.stdout.write(`LAUNCH-NEAR ${JSON.stringify(r)}\n`);
        expect(r.hit).toBe(true);
        expect(r.burst).toBeDefined();
        expect(r.burst!.targetGap).toBeLessThan(40);
        expect(r.fastest).toBeLessThan(20);
    });
});
