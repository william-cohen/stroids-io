import { appendFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { INPUT_THRUST } from '@stroids/shared';
import { startSim } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Join, hold thrust from the first frame (a player who presses at once), then wander; count what the server dropped as late. */
async function join(lagMs: number, jitterMs: number, seed: number) {
    const sim = await startSim({ asteroids: 0 });
    const c = sim.join({ lagMs, jitterMs, seed });
    c.bits = INPUT_THRUST;
    setTimeout(() => sim.wander(c, seed), 400);
    await sim.run(3000);
    const first3s = sim.stats().droppedLate;
    const lateSeen3s = c.session.lateInputs;
    const leads: number[] = [];
    const sampler = setInterval(() => leads.push(c.session.lastLead), 100);
    await sim.run(12_000);
    clearInterval(sampler);
    return { first3s, lateSeen3s, meanLead: leads.reduce((a, b) => a + b, 0) / leads.length, resyncs: c.session.clock.resyncs };
}

describe('probe', () => {
    it('prints', async () => {
        const rows: string[] = [];
        for (const [lag, jit] of [[200, 30], [260, 40], [400, 60], [400, 0]]) {
            const rs = [];
            for (let seed = 1; seed <= 12; seed++) rs.push(await join(lag, jit, seed));
            const drops = rs.map((r) => r.first3s);
            rows.push(`lag ${lag} jit ${jit}: droppedLate/3s mean ${(drops.reduce((a, b) => a + b, 0) / rs.length).toFixed(2)} max ${Math.max(...drops)} zero-runs ${drops.filter((d) => d === 0).length}/12 | settled lead ${(rs.reduce((a, r) => a + r.meanLead, 0) / rs.length).toFixed(2)} resyncs ${(rs.reduce((a, r) => a + r.resyncs, 0) / rs.length).toFixed(1)}`);
        }
        appendFileSync(process.env.PROBE_OUT ?? '/dev/null', rows.join('\n') + '\n');
    }, 600_000);
});
