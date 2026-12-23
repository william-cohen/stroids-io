import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeHello, encodeInput } from '@stroids/shared';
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
