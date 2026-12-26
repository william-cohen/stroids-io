import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_RIGHT, INPUT_THRUST, TICK_MS, encodeHello, encodeInput } from '@stroids/shared';
import { BOT_TARGET } from '../src/bots';
import { startSim, type NetOptions } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Fly one player for `seconds` of virtual time after a 3 s warm-up; return the numbers. */
async function fly(net: NetOptions, seconds = 60) {
    const sim = await startSim();
    const c = sim.join(net);
    sim.wander(c, 7);
    await sim.run(3000);
    const s0 = { ...c.session.clock, late: c.session.lateInputs, corrections: c.session.predictor.corrections };
    c.errors.length = 0;
    const leads: number[] = [];
    const sampler = setInterval(() => leads.push(c.session.lastLead), 100);
    await sim.run(seconds * 1000);
    clearInterval(sampler);
    const st = sim.stats();
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`,
        rttMs: Math.round(c.session.clock.rttMs),
        meanLead: +(leads.reduce((a, b) => a + b, 0) / leads.length).toFixed(2),
        lateInputs: c.session.lateInputs - s0.late,
        resyncs: c.session.clock.resyncs - s0.resyncs,
        corrections: c.session.predictor.corrections - s0.corrections,
        maxError: +Math.max(...c.errors).toFixed(3),
        snapshotsWithError: c.errors.filter((e) => e > 0).length,
        snapshots: c.errors.length,
        serverApplied: st.applied,
        serverDroppedLate: st.droppedLate,
        startupResyncs: s0.resyncs,
    };
}

describe('netcode over a simulated network (real World, real client Session)', () => {
    const results: unknown[] = [];

    it.each([
        { lagMs: 0, jitterMs: 0 },
        { lagMs: 100, jitterMs: 20 },
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 400, jitterMs: 60 },
    ])('with $lagMs ms lag and $jitterMs ms jitter, prediction never misses', async (net) => {
        const r = await fly(net);
        results.push(r);
        console.log(JSON.stringify(r));
        expect(r.resyncs).toBe(0);
        // A snapshot reporting a late input: at most one a minute (1,800 inputs).
        expect(r.lateInputs).toBeLessThanOrEqual(1);
        expect(r.maxError).toBe(0);
        // Inputs go only on change, so each lead is one input's, not the least of two a
        // snapshot: noisier, and the buffer grows to fit (2.5 ticks at lag 400 jitter 60).
        expect(Math.abs(r.meanLead - 1.5)).toBeLessThan(1.25);
    });

    it('with heavy jitter (100 ± 60 ms each way) the buffer grows so inputs still arrive in time', async () => {
        const r = await fly({ lagMs: 200, jitterMs: 120 });
        console.log(JSON.stringify(r));
        expect(r.resyncs).toBe(0);
        expect(r.lateInputs).toBeLessThanOrEqual(1);
        expect(r.maxError).toBe(0);
        expect(r.meanLead).toBeGreaterThan(2); // a bigger buffer than on a steady link
    });

    // Not 60: the idle close counts from the last input, which can be a 2 s heartbeat before the tab hid.
    async function hiddenTab(hiddenS: number, seed?: number) {
        const sim = await startSim({ seed });
        const c = sim.join({ lagMs: 200, jitterMs: 30 });
        sim.wander(c, 3);
        await sim.run(5000);
        c.pausedUntil = Date.now() + hiddenS * 1000;
        await sim.run(hiddenS * 1000);
        // Within a second of coming back, the server applies inputs again (the restart sends one at once)...
        const back = sim.stats().applied;
        await sim.run(1000);
        expect(sim.stats().applied - back).toBeGreaterThan(0);
        // ...and from then on every input arrives in time and prediction is exact.
        const steady = sim.stats();
        const sent = c.session.predictor.messagesSent;
        c.errors.length = 0;
        await sim.run(10_000);
        const end = sim.stats();
        // All sent, but the few still on their way at the end.
        expect(end.applied - steady.applied).toBeGreaterThan(c.session.predictor.messagesSent - sent - 3);
        expect(end.droppedEarly - steady.droppedEarly).toBe(0);
        expect(end.droppedLate - steady.droppedLate).toBe(0);
        expect(Math.max(...c.errors)).toBe(0);
    }

    it.each([2, 3, 6, 55])('after a %i s hidden tab, inputs are applied again within a second', (hiddenS) => hiddenTab(hiddenS));

    // #67: the ship hit a rock while deaths were held (inputs late just after the tab came back), and the
    // grace that hold gave it stayed in the predicted frames after the hold ended, until the server's
    // snapshot had it dead: a prediction error of 10 units. Failed on 1b5ef68; passes since #68 without the fix too.
    it('after a 55 s hidden tab on world seed 393736923, a death held while inputs were late is predicted once they are not', () => hiddenTab(55, 393736923));
});

describe('flood limit', () => {
    it('closes a socket sending at 200/s, even though every few messages fit the budget', async () => {
        const sim = await startSim();
        const sock = sim.rawSocket();
        sock.send(encodeHello('flood'));
        await sim.run(100);
        // 200/s, one every 5 ms. The bucket refills a token every 16.7 ms, so about one
        // message in three gets through: a rule of "N over budget in a row" never fires.
        const tick = sim.stats().tick;
        let seq = 1;
        const spam = setInterval(() => sock.send(encodeInput(seq++, tick + 2, 0)), 5);
        const start = Date.now();
        while (!sock.closed && Date.now() - start < 5000) await sim.run(5);
        clearInterval(spam);
        expect(sock.closed).toEqual({ code: 1008, reason: 'flood' });
        // The burst of 120 lasts ~0.85 s at this rate, then 60 drops take ~0.4 s.
        expect(Date.now() - start).toBeLessThan(2000);
        expect(sim.stats().players).toBe(0);
    });

    it('keeps a socket sending at 60/s, the budget, for 10 s', async () => {
        const sim = await startSim();
        const sock = sim.rawSocket();
        sock.send(encodeHello('steady'));
        await sim.run(100);
        let seq = 1;
        const steady = setInterval(() => sock.send(encodeInput(seq++, sim.stats().tick + 2, 0)), 1000 / 59);
        await sim.run(10_000);
        clearInterval(steady);
        expect(sock.closed).toBeUndefined();
        expect(sim.stats().players).toBe(1);
    });
});

describe('the World loop', () => {
    it('survives a tick that throws (e.g. a RangeError from the asteroid field) and keeps going', async () => {
        const sim = await startSim();
        const c = sim.join({ lagMs: 50, jitterMs: 0 });
        await sim.run(1000);
        const world = sim.world as unknown as { step: (t: number) => void };
        const step = world.step.bind(world);
        let calls = 0;
        world.step = (t) => {
            if (calls++ === 3) throw new RangeError('asteroidAt: tick must be finite');
            step(t);
        };
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const before = sim.stats().ticksRun;
        await sim.run(1000);
        expect(error).toHaveBeenCalledWith('tick failed', expect.any(RangeError));
        expect(sim.stats().ticksRun - before).toBeGreaterThanOrEqual(27); // ~30, less the one that threw
        expect(sim.stats().loopRunning).toBe(true);
        expect(c.session.latest!.tick).toBeGreaterThan(before);
    });
});

describe('other ships over a simulated network (real World, real client Sessions)', () => {
    /**
     * A idles; B circles (thrust + turn: the hardest curve a ship flies). Both are put
     * near the middle. Each frame, A's drawn B is compared with where B really was at
     * the tick A is drawing it at.
     */
    async function watch(net: NetOptions, opts: { seconds?: number; hideA?: [number, number]; seeds?: [number, number] } = {}) {
        const sim = await startSim({ asteroids: 0 });
        const a = sim.join({ ...net, seed: opts.seeds?.[0] ?? 3 });
        const b = sim.join({ ...net, seed: opts.seeds?.[1] ?? 4 });
        await sim.run(500); // the Hellos arrive
        sim.place(a, 5000, 5000);
        sim.place(b, 5200, 5000);
        b.bits = INPUT_THRUST | INPUT_RIGHT;
        const players = (sim.world as unknown as { players: Map<WebSocket, { ship: { x: number; y: number } }> }).players;
        const truth = new Map<number, { x: number; y: number }>();
        const world = sim.world as unknown as { step: (t: number) => void };
        const step = world.step.bind(world);
        world.step = (t) => {
            step(t);
            const ship = players.get(b.ws)!.ship;
            truth.set(t, { x: ship.x, y: ship.y });
        };
        const id = b.session.welcome!.you;
        const frames: Array<{ x: number; y: number; err: number }> = [];
        // What the draw clock did, a point per probe: when, the tick, the delay behind the stream, the jitter it covers.
        const trace: Array<{ ms: number; tick: number; delay: number; jitter: number }> = [];
        let worst = 0;
        const t0 = Date.now();
        const sampler = setInterval(() => {
            const now = Date.now();
            if (opts.hideA && now - t0 >= opts.hideA[0] && now - t0 < opts.hideA[1]) return;
            // Pose it at exactly this instant (the frame loop's last pose may be a few ms old).
            const tick = a.session.clock.interpTick(now);
            const held = a.session.interp.held;
            a.session.interp.update(tick);
            a.session.interp.held = held; // the frame loop counts starved frames; don't count this probe's too
            const track = a.session.interp.get(id);
            const clock = a.session.clock;
            trace.push({ ms: now - t0, tick, delay: clock.interpDelay(now), jitter: clock.jitterTicks });
            if (!track?.drawn || now - t0 < 3000) return;
            const lo = truth.get(Math.floor(tick));
            const hi = truth.get(Math.floor(tick) + 1);
            if (!lo || !hi) return;
            const u = tick - Math.floor(tick);
            const err = Math.hypot(track.pose.x - (lo.x + (hi.x - lo.x) * u), track.pose.y - (lo.y + (hi.y - lo.y) * u));
            frames.push({ x: track.pose.x, y: track.pose.y, err });
            worst = Math.max(worst, err);
        }, 1000 / 60);
        await sim.run((opts.seconds ?? 30) * 1000);
        clearInterval(sampler);
        let maxStep = 0;
        let steps = 0;
        for (let i = 1; i < frames.length; i++) {
            const d = Math.hypot(frames[i].x - frames[i - 1].x, frames[i].y - frames[i - 1].y);
            // Across a gap (a hidden tab) a big step is expected: only count consecutive frames.
            if (d < 100) { maxStep = Math.max(maxStep, d); steps++; }
        }
        vi.clearAllTimers(); // this sim's frame loops and world must not keep running under the next one
        return { a, b, frames: frames.length, steps, worst, maxStep, sim, id, trace };
    }

    it('at lag 150 jitter 30, B glides in A\'s view: continuous, true to B\'s path, never extrapolated', async () => {
        const r = await watch({ lagMs: 150, jitterMs: 30 });
        const interp = r.a.session.interp;
        console.log(JSON.stringify({ frames: r.frames, worstErr: +r.worst.toFixed(3), maxStep: +r.maxStep.toFixed(2), held: interp.held }));
        expect(r.frames).toBeGreaterThan(1500);
        expect(interp.get(r.id)?.name).toBe('sim');
        expect(interp.held).toBe(0);
        // Speed is at most ~17.1 units a tick; frames are half a tick apart (and Date.now is whole ms).
        expect(r.maxStep).toBeLessThan(17.2 * 0.5 * 1.5);
        expect(r.worst).toBeLessThan(0.5);
    });

    // Seeds are what make a network lucky or not, so these run over many of them.
    const SEEDS = Array.from({ length: 12 }, (_, k): [number, number] => [1 + 2 * k, 2 + 2 * k]);

    it('at lag 150 jitter 30, the claim: no seed ever starves the buffer', async () => {
        const held = [];
        for (const seeds of SEEDS) {
            const r = await watch({ lagMs: 150, jitterMs: 30 }, { seeds, seconds: 20 });
            held.push(r.a.session.interp.held);
            expect(r.worst).toBeLessThan(0.5);
        }
        expect(held, `held frames per seed pair: ${held}`).toEqual(SEEDS.map(() => 0));
    });

    it('at lag 300 jitter 60 the delay grows to fit: no seed starves the buffer (a fixed 3 starved 0.016%)', async () => {
        const held = [];
        let frames = 0;
        for (const seeds of SEEDS) {
            const r = await watch({ lagMs: 300, jitterMs: 60 }, { seeds, seconds: 20 });
            held.push(r.a.session.interp.held);
            frames += r.frames;
            expect(r.worst).toBeLessThan(0.5); // drawn positions stay true; starvation only freezes a ship briefly
        }
        const total = held.reduce((x, y) => x + y, 0);
        console.log(JSON.stringify({ heldPerSeed: held, total, frames, pct: +((100 * total) / frames).toFixed(3) }));
        expect(total, `held frames per seed pair: ${held} of ${frames} frames`).toBe(0);
    });

    describe('with bursty jitter: stalls on top of lag 150 jitter 30', () => {
        const stalls = (forMs: [number, number], until?: number, lagMs = 150, jitterMs = 30): NetOptions => ({ lagMs, jitterMs, stalls: { everyMs: [3000, 8000], forMs, until } });
        /** Stalls the cap (8 ticks) can nearly cover, and the 200-500 ms ones it can't. */
        const SHORT: [number, number] = [100, 180];
        const LONG: [number, number] = [200, 500];

        /** Delay (ticks behind the stream) over time: min and max in each `bucketMs` of the run, and the jitter it is covering. */
        function delays(trace: Array<{ ms: number; delay: number; jitter: number }>, bucketMs = 5000) {
            const rows: Array<{ s: number; delayMin: number; delayMax: number; jitterMax: number }> = [];
            for (const p of trace) {
                const k = Math.floor(p.ms / bucketMs);
                const r = rows[k] ??= { s: (k * bucketMs) / 1000, delayMin: Infinity, delayMax: -Infinity, jitterMax: 0 };
                r.delayMin = Math.min(r.delayMin, p.delay);
                r.delayMax = Math.max(r.delayMax, p.delay);
                r.jitterMax = Math.max(r.jitterMax, p.jitter);
            }
            return rows.map((r) => ({ ...r, delayMin: +r.delayMin.toFixed(2), delayMax: +r.delayMax.toFixed(2), jitterMax: +r.jitterMax.toFixed(2) }));
        }

        /** How the draw clock moved between probes: ticks of draw time per tick of real time, at its slowest and fastest, and how often it went backwards. */
        function clockMoves(trace: Array<{ ms: number; tick: number }>) {
            let slowest = Infinity;
            let fastest = -Infinity;
            let backwards = 0;
            for (let i = 1; i < trace.length; i++) {
                const dt = (trace[i].ms - trace[i - 1].ms) / TICK_MS;
                const dTick = trace[i].tick - trace[i - 1].tick;
                if (dTick < 0) backwards++;
                if (dt > 0) { slowest = Math.min(slowest, dTick / dt); fastest = Math.max(fastest, dTick / dt); }
            }
            return { slowest: +slowest.toFixed(3), fastest: +fastest.toFixed(3), backwards };
        }

        /** Run every seed pair; frames starved over frames, and the delay and clock behaviour overall. */
        async function over(net: NetOptions, seconds: number, label: string) {
            const held: number[] = [];
            let frames = 0;
            let delayMax = 0;
            let slowest = Infinity;
            let fastest = -Infinity;
            let backwards = 0;
            const traces: Array<Array<{ ms: number; tick: number; delay: number; jitter: number }>> = [];
            for (const seeds of SEEDS) {
                const r = await watch(net, { seeds, seconds });
                held.push(r.a.session.interp.held);
                frames += r.frames;
                traces.push(r.trace);
                const m = clockMoves(r.trace);
                slowest = Math.min(slowest, m.slowest);
                fastest = Math.max(fastest, m.fastest);
                backwards += m.backwards;
                delayMax = Math.max(delayMax, ...r.trace.map((p) => p.delay));
            }
            const total = held.reduce((x, y) => x + y, 0);
            const out = { label, heldPerSeed: held, total, frames, pct: +((100 * total) / frames).toFixed(3), delayMax: +delayMax.toFixed(2), slowest, fastest, backwards };
            console.log(JSON.stringify(out));
            return { ...out, traces };
        }

        it('a calm link at lag 150 jitter 30: the delay settles near 3 ticks, on every seed', async () => {
            const r = await over({ lagMs: 150, jitterMs: 30 }, 30, 'calm 150/30');
            for (const t of r.traces) {
                const settled = t.filter((p) => p.ms > 10_000).map((p) => p.delay);
                expect(Math.min(...settled)).toBeGreaterThan(2.4);
                expect(Math.max(...settled)).toBeLessThan(3.6);
            }
            expect(r.total).toBe(0);
            expect(r.backwards).toBe(0);
        });

        it('short stalls (100-180 ms): the delay grows to cover them and extrapolation all but stops', async () => {
            const r = await over(stalls(SHORT), 60, 'short stalls 100-180 ms');
            console.log(JSON.stringify({ table: delays(r.traces[0]) }));
            expect(r.backwards).toBe(0);
            expect(r.delayMax).toBeLessThan(8.5);
            expect(r.pct).toBeLessThan(0.5);
        });

        it('a far-away player (lag 260 as measured from Australia, jitter 40, stalls of 100-250 ms) is covered too', async () => {
            const r = await over(stalls([100, 250], undefined, 260, 40), 60, 'lag 260 jitter 40, stalls 100-250 ms');
            console.log(JSON.stringify({ table: delays(r.traces[0]) }));
            expect(r.backwards).toBe(0);
            expect(r.delayMax).toBeLessThan(8.5);
            expect(r.pct).toBeLessThan(0.6);
        });

        it('long stalls (200-500 ms): the delay reaches its cap, and extrapolation is cut', async () => {
            const r = await over(stalls(LONG), 60, 'long stalls 200-500 ms');
            console.log(JSON.stringify({ table: delays(r.traces[0]) }));
            expect(r.backwards).toBe(0);
            expect(r.delayMax).toBeGreaterThan(7);
            expect(r.delayMax).toBeLessThan(8.5);
            // What the fixed delay of 3 left: see the PR. Stalls past ~6 ticks of lateness can't be covered at a cap of 8.
            expect(r.pct).toBeLessThan(2);
        });

        it('the draw clock only ever speeds up or slows down a little, never backwards, never a jump', async () => {
            const r = await over(stalls(LONG), 30, 'clock rate under long stalls');
            expect(r.backwards).toBe(0);
            expect(r.slowest).toBeGreaterThan(0.85); // at worst ~0.9, and probes are whole ms
            expect(r.fastest).toBeLessThan(1.1); // at most 1.05
        });

        it('when the stalls stop the delay shrinks back to about 3, gradually', async () => {
            // Stalls for the first 15 s, then 45 s of calm: the window (8 s) forgets them.
            const r = await over(stalls(SHORT, 15_000), 60, 'stalls until 15 s, then calm');
            let grew = 0;
            for (const t of r.traces) {
                const early = Math.max(...t.filter((p) => p.ms < 25_000).map((p) => p.delay));
                if (early > 3.5) grew++;
                const late = t.filter((p) => p.ms > 45_000).map((p) => p.delay);
                console.log(JSON.stringify({ early: +early.toFixed(2), lateMin: +Math.min(...late).toFixed(2), lateMax: +Math.max(...late).toFixed(2) }));
                expect(Math.max(...late)).toBeLessThan(3.6);
            }
            expect(grew, 'seeds whose delay grew during the stalls').toBeGreaterThanOrEqual(8);
            expect(r.backwards).toBe(0);
        });
    });

    it('a 6 s hidden tab (no frames) comes back drawing B in the right place with no starvation afterwards', async () => {
        const r = await watch({ lagMs: 150, jitterMs: 30 }, { seconds: 30, hideA: [8000, 14000] });
        const held = r.a.session.interp.held;
        console.log(JSON.stringify({ frames: r.frames, worstErr: +r.worst.toFixed(3), held }));
        expect(held).toBe(0);
        expect(r.worst).toBeLessThan(0.5);
        expect(r.frames).toBeGreaterThan(1000);
    });

    it('B leaving and coming back: A sees B go and return', async () => {
        const sim = await startSim({ asteroids: 0 });
        const a = sim.join({ lagMs: 100, jitterMs: 20, seed: 3 });
        const b = sim.join({ lagMs: 100, jitterMs: 20, seed: 4 });
        await sim.run(500);
        sim.place(a, 5000, 5000);
        sim.place(b, 5200, 5000);
        await sim.run(1500);
        const id = b.session.welcome!.you;
        expect(a.session.interp.get(id)?.drawn).toBe(true);
        sim.place(b, 8000, 8000);
        await sim.run(1000);
        expect(a.session.interp.get(id)).toBeUndefined();
        expect(a.session.interp.size).toBe(0);
        sim.place(b, 5300, 5000);
        await sim.run(1000);
        const back = a.session.interp.get(id);
        expect(back?.drawn).toBe(true);
        expect(back?.name).toBe('sim');
        expect(a.session.interp.held).toBe(0);
        void TICK_MS;
    });
});

describe('with bots in the world (real World, real client Session)', () => {
    it('a player alone with the full set of bots predicts exactly as without: no correction, no late input, and the bots are drawn with their names', async () => {
        for (const net of [{ lagMs: 150, jitterMs: 30 }, { lagMs: 300, jitterMs: 60 }]) {
            const sim = await startSim({ bots: BOT_TARGET });
            const c = sim.join({ ...net, seed: 5 });
            sim.wander(c, 7);
            await sim.run(3000);
            const late0 = c.session.lateInputs;
            const corrections0 = c.session.predictor.corrections;
            c.errors.length = 0;
            let metBots = 0;
            const ids = new Set<number>();
            const sampler = setInterval(() => {
                for (const id of sim.stats().bots ? botIds(sim.world) : []) {
                    const t = c.session.interp.get(id);
                    if (t?.drawn) { ids.add(id); expect(/^\[(bot|ace)\] /.test(t.name)).toBe(true); }
                }
                metBots = ids.size;
            }, 250);
            await sim.run(120_000);
            clearInterval(sampler);
            expect(sim.stats().bots).toBe(BOT_TARGET);
            expect(c.session.lateInputs - late0).toBeLessThanOrEqual(2);
            expect(c.session.clock.resyncs).toBe(0);
            expect(Math.max(...c.errors)).toBe(0);
            expect(c.session.predictor.corrections - corrections0).toBe(0);
            expect(metBots).toBeGreaterThan(0);
            expect(c.session.interp.held).toBe(0);
            vi.clearAllTimers();
        }
    });
});

function botIds(world: unknown): number[] {
    return [...(world as { bots: Set<{ id: number }> }).bots].map((b) => b.id);
}
