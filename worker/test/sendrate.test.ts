import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, TICK_MS, encodeHello, encodeInput } from '@stroids/shared';
import { startSim, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Ways of playing, each setting the held keys over time. */
const patterns: Record<string, (c: SimClient, sim: Awaited<ReturnType<typeof startSim>>) => void> = {
    idle: () => {},
    'hold thrust': (c) => { c.bits = INPUT_THRUST; },
    // Thrust held, a 150 ms tap of right every 500 ms.
    'tap turns': (c) => {
        c.bits = INPUT_THRUST;
        setInterval(() => {
            c.bits = INPUT_THRUST | INPUT_RIGHT;
            setTimeout(() => { c.bits = INPUT_THRUST; }, 150);
        }, 500);
    },
    // The netsim's wander: new keys every 300-900 ms.
    'active flying': (c, sim) => sim.wander(c, 7),
    // Keys change every 50 ms (faster than anyone plays): the 15/s cap must hold.
    frantic: (c) => {
        let i = 0;
        setInterval(() => { c.bits = [INPUT_THRUST, INPUT_LEFT, INPUT_THRUST | INPUT_RIGHT, 0][i++ % 4]; }, 50);
    },
};

/**
 * Messages per second a client sends (counted where they reach the World) for each pattern,
 * with prediction and clock numbers alongside, at lag 200 jitter 30 for 60 s after a 3 s warm-up.
 */
async function measure(name: string, seconds = 60, net = { lagMs: 200, jitterMs: 30 }) {
    const sim = await startSim({ asteroids: 0 });
    let received = 0;
    const real = sim.world.webSocketMessage.bind(sim.world);
    sim.world.webSocketMessage = (ws, msg) => { received++; real(ws, msg); };
    const c = sim.join(net);
    patterns[name](c, sim);
    await sim.run(3000);
    const r0 = received;
    const late0 = c.session.lateInputs;
    const resync0 = c.session.clock.resyncs;
    const corr0 = c.session.predictor.corrections;
    c.session.maxAngleError = 0;
    c.errors.length = 0;
    const leads: number[] = [];
    const targets: number[] = [];
    const sampler = setInterval(() => { leads.push(c.session.clock.lead); targets.push(c.session.clock.target); }, 100);
    await sim.run(seconds * 1000);
    clearInterval(sampler);
    const mean = leads.reduce((a, b) => a + b, 0) / leads.length;
    const sd = Math.sqrt(leads.reduce((a, b) => a + (b - mean) ** 2, 0) / leads.length);
    return {
        pattern: name,
        msgsPerSec: +((received - r0) / seconds).toFixed(2),
        maxError: +Math.max(0, ...c.errors).toFixed(3),
        // Degrees: a mispredicted turn shows here, not in the distance.
        maxAngleError: +((c.session.maxAngleError * 360) / 4096).toFixed(2),
        corrections: c.session.predictor.corrections - corr0,
        lateInputs: c.session.lateInputs - late0,
        resyncs: c.session.clock.resyncs - resync0,
        leadMean: +mean.toFixed(2),
        leadSd: +sd.toFixed(2),
        leadMin: +Math.min(...leads).toFixed(2),
        leadMax: +Math.max(...leads).toFixed(2),
        targetMean: +(targets.reduce((a, b) => a + b, 0) / targets.length).toFixed(2),
        rate: c.session.clock.rate,
        idleKicked: sim.stats().kicked,
    };
}

describe('messages a client sends, by way of playing (lag 200 jitter 30)', () => {
    it.each(Object.keys(patterns))('%s', async (name) => {
        const r = await measure(name);
        console.log(`SENDRATE ${JSON.stringify(r)}`);
        expect(r.maxError).toBe(0);
        expect(r.maxAngleError).toBe(0);
        expect(r.corrections).toBe(0);
        expect(r.resyncs).toBe(0);
        expect(r.idleKicked).toBe(0);
    });
});

/**
 * Deaths predicted against the server's in a big crowd, for comparing builds: set
 * BIG_CROWD=1 (it takes a minute or two). The same counting as deadly.test.ts's crowd.
 */
describe.runIf(process.env.BIG_CROWD)('deaths in a big crowd', () => {
    it.each([
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 260, jitterMs: 40 },
        { lagMs: 400, jitterMs: 60 },
        { lagMs: 200, jitterMs: 120 },
    ])('at $lagMs ms lag and $jitterMs ms jitter', async (net) => {
        const sim = await startSim();
        let received = 0;
        const real = sim.world.webSocketMessage.bind(sim.world);
        sim.world.webSocketMessage = (ws, msg) => { received++; real(ws, msg); };
        const cs = Array.from({ length: 8 }, (_, i) => sim.join({ ...net, seed: 50 + i }));
        cs.forEach((c, i) => sim.wander(c, 500 + i));
        const seconds = 1200;
        await sim.run(seconds * 1000);
        let server = 0, missed = 0, phantom = 0, held = 0;
        for (const c of cs) {
            const last = c.session.latest!.tick;
            const s = new Set(c.session.serverDeaths.filter((t) => t <= last));
            const p = new Set(c.session.predictor.predictedDeaths.filter((t) => t <= last));
            const h = new Set(c.session.predictor.heldDeaths);
            server += s.size;
            for (const t of s) if (!p.has(t)) h.has(t) ? held++ : missed++;
            for (const t of p) if (!s.has(t)) phantom++;
        }
        const r = { net: `${net.lagMs}/${net.jitterMs}`, serverDeaths: server, missed, phantom, held, msgsPerSecPerPlayer: +(received / seconds / 8).toFixed(2) };
        console.log(`BIGCROWD ${JSON.stringify(r)}`);
        expect(missed + phantom).toBe(0);
    }, 600_000);
});

describe('World: a newer input for an earlier tick (the client clock jumped back)', () => {
    it('clears the older inputs queued for later ticks, so they never apply', async () => {
        const sim = await startSim({ asteroids: 0 });
        const sock = sim.rawSocket();
        sock.send(encodeHello('jump'));
        await sim.run(500);
        const t = sim.stats().tick;
        // Sent before the jump: RIGHT for t+20 and t+25. After it: nothing held, for t+5.
        sock.send(encodeInput(1, t + 20, INPUT_RIGHT));
        sock.send(encodeInput(2, t + 25, INPUT_RIGHT | INPUT_THRUST));
        sock.send(encodeInput(3, t + 5, 0));
        await sim.run(40 * TICK_MS);
        const players = (sim.world as unknown as { players: Map<unknown, { lastBits: number; ackSeq: number }> }).players;
        const p = [...players.values()][0];
        expect(p.lastBits).toBe(0);
        expect(p.ackSeq).toBe(3);
    });

    it('leaves later inputs from newer seqs alone (the normal case)', async () => {
        const sim = await startSim({ asteroids: 0 });
        const sock = sim.rawSocket();
        sock.send(encodeHello('normal'));
        await sim.run(500);
        const t = sim.stats().tick;
        sock.send(encodeInput(1, t + 5, INPUT_RIGHT));
        sock.send(encodeInput(2, t + 20, INPUT_THRUST));
        await sim.run(40 * TICK_MS);
        const players = (sim.world as unknown as { players: Map<unknown, { lastBits: number; ackSeq: number }> }).players;
        expect([...players.values()][0]).toMatchObject({ lastBits: INPUT_THRUST, ackSeq: 2 });
    });
});
