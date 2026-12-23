import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    it('recovers from a 2 s hidden tab without getting stuck', async () => {
        const sim = await startSim();
        const c = sim.join({ lagMs: 200, jitterMs: 30 });
        sim.wander(c, 3);
        await sim.run(5000);
        c.pausedUntil = Date.now() + 2000;
        await sim.run(5000);
        const before = sim.stats().applied;
        await sim.run(10_000);
        // Inputs flow again (about 30 a second) and arrive on time.
        expect(sim.stats().applied - before).toBeGreaterThan(280);
        const errs = c.errors.slice(-100);
        expect(Math.max(...errs)).toBe(0);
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
