import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_THRUST } from '@stroids/shared';
import { startSim } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/**
 * #64: a player who holds thrust from the first frame, then plays on. Before the fix the first
 * input was stamped for the first snapshot's tick, a round trip in the past, so the server dropped it
 * (and the late lead it reported made the clock jump forward); with only one Hello round trip to
 * start the clock from, jitter could still drop the next one.
 */
describe('joining: the first inputs arrive in time (#64)', () => {
    const cases = [
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 260, jitterMs: 40 },
        { lagMs: 400, jitterMs: 60 },
    ];
    it.each(cases.flatMap((net) => [1, 2, 3, 4].map((seed) => ({ ...net, seed }))))(
        'lag $lagMs jitter $jitterMs seed $seed: nothing dropped late in the first 3 s, no resync, lead settles low',
        async ({ lagMs, jitterMs, seed }) => {
            const sim = await startSim({ asteroids: 0 });
            const c = sim.join({ lagMs, jitterMs, seed });
            c.bits = INPUT_THRUST;
            setTimeout(() => sim.wander(c, seed), 400);
            await sim.run(3000);
            expect(sim.stats().droppedLate).toBe(0);
            expect(c.session.lateInputs).toBe(0);
            await sim.run(17_000);
            const leads: number[] = [];
            const sampler = setInterval(() => leads.push(c.session.lastLead), 100);
            await sim.run(15_000);
            clearInterval(sampler);
            expect(c.session.clock.resyncs).toBe(0);
            // Settled: as it is after a minute of play (netsim.test.ts), not the margin the clock started with.
            expect(leads.reduce((a, b) => a + b, 0) / leads.length).toBeLessThan(3);
        },
        60_000,
    );
});
