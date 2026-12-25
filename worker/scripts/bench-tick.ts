// Time World.step (inputs, physics, snapshot encode + send) for 1..MAX_PLAYERS players, in Node.
// workerd freezes timers during execution, so tick time can't be measured inside the DO.
// Run: npx tsx scripts/bench-tick.ts           (BOTS=16 npx tsx scripts/bench-tick.ts: with bots)
import { encodeHello, encodeInput } from '@stroids/shared';
import { MAX_PLAYERS, World } from '../src/World';

async function bench(players: number, ticks = 3000, bots = 0) {
    const ctx = {
        storage: { get: async () => undefined, put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    let now = 1_766_448_000_000;
    const world = new World(ctx, { BOTS: 0 } as never, () => now);
    await new Promise((r) => setTimeout(r, 0)); // the constructor's storage reads
    let bytes = 0;
    const sockets = Array.from({ length: players }, () => ({ send: (d: Uint8Array) => { bytes += d.byteLength; }, close() {}, readyState: 1 }) as unknown as WebSocket);
    for (const ws of sockets) world.webSocketMessage(ws, encodeHello('bench'));
    const w = world as unknown as { tick: number; stopLoop(): void; brains?: { target: number; sync(people: number): void } };
    w.stopLoop(); // drive ticks by hand
    // The World gives a crowd fewer bots (16 less one per person past four), so to cost 16 bots among 100 people
    // raise the target by the crowd's share, then sync.
    if (bots > 0 && w.brains) {
        w.brains.target = bots + Math.max(0, players - 4);
        w.brains.sync(players);
    }
    let seq = 0;
    const time = (n: number) => {
        const t0 = performance.now();
        for (let i = 0; i < n; i++) {
            const t = w.tick + 1;
            seq++;
            for (const ws of sockets) world.webSocketMessage(ws, encodeInput(seq, t + 1, seq % 7));
            now += 1000; // keep the rate limiter happy
            w.tick = t;
            world.step(t);
        }
        return performance.now() - t0;
    };
    time(300); // warm up
    bytes = 0;
    const ms = time(ticks);
    return { players, bots, usPerTick: +((ms / ticks) * 1000).toFixed(1), budgetUsedPct: +(((ms / ticks) / (1000 / 30)) * 100).toFixed(2), bytesOutPerPlayerPerSec: Math.round((bytes / ticks) * 30 / players) };
}

// BOTS=16 adds bots to every row (the World reads it; a World without bots ignores it).
const bots = Number(process.env.BOTS ?? 0);
const rows = [];
for (const n of [1, 4, 10, 32, 100, MAX_PLAYERS]) rows.push(await bench(n, 3000, bots));
console.table(rows);
process.exit(0);
