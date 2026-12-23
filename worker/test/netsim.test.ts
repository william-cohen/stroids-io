import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_RIGHT, INPUT_THRUST, TICK_MS, encodeHello, encodeInput } from '@stroids/shared';
import { startSim, type NetOptions } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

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
        expect(Math.abs(r.meanLead - 1.5)).toBeLessThan(1);
    });

    it('with heavy jitter (100 ± 60 ms each way) the buffer grows so inputs still arrive in time', async () => {
        const r = await fly({ lagMs: 200, jitterMs: 120 });
        console.log(JSON.stringify(r));
        expect(r.resyncs).toBe(0);
        expect(r.lateInputs).toBeLessThanOrEqual(1);
        expect(r.maxError).toBe(0);
        expect(r.meanLead).toBeGreaterThan(2); // a bigger buffer than on a steady link
    });

    it.each([2, 3, 6, 60])('after a %i s hidden tab, inputs are applied again within a second', async (hiddenS) => {
        const sim = await startSim();
        const c = sim.join({ lagMs: 200, jitterMs: 30 });
        sim.wander(c, 3);
        await sim.run(5000);
        c.pausedUntil = Date.now() + hiddenS * 1000;
        await sim.run(hiddenS * 1000);
        // Within a second of coming back, the server applies inputs again...
        const back = sim.stats().applied;
        await sim.run(1000);
        expect(sim.stats().applied - back).toBeGreaterThan(10);
        // ...and from then on every tick's input arrives in time and prediction is exact.
        const steady = sim.stats();
        c.errors.length = 0;
        await sim.run(10_000);
        const end = sim.stats();
        expect(end.applied - steady.applied).toBeGreaterThan(290);
        expect(end.droppedEarly - steady.droppedEarly).toBe(0);
        expect(end.droppedLate - steady.droppedLate).toBe(0);
        expect(Math.max(...c.errors)).toBe(0);
    });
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
        const sim = await startSim();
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
        return { a, b, frames: frames.length, steps, worst, maxStep, sim, id };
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

    it('at lag 300 jitter 60 INTERP_DELAY_TICKS is at its edge: a few starved frames, under 0.5%', async () => {
        // Delay 3 is not inside the margin here: some seeds drop a few frames (see #46, an adaptive delay).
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
        expect(total, `held frames per seed pair: ${held} of ${frames} frames`).toBeLessThan(frames * 0.005);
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
        const sim = await startSim();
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
