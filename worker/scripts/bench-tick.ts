// Time World.step (inputs, physics, snapshot encode + send) for 1..MAX_PLAYERS players, in Node.
// workerd freezes timers during execution, so tick time can't be measured inside the DO.
// Run: npx tsx scripts/bench-tick.ts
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
    const world = new World(ctx, { BOTS: bots } as never, () => now);
    await new Promise((r) => setTimeout(r, 0)); // the constructor's storage reads
    let bytes = 0;
    const sockets = Array.from({ length: players }, () => ({ send: (d: Uint8Array) => { bytes += d.byteLength; }, close() {}, readyState: 1 }) as unknown as WebSocket);
    for (const ws of sockets) world.webSocketMessage(ws, encodeHello('bench'));
    const w = world as unknown as { tick: number; stopLoop(): void };
    w.stopLoop(); // drive ticks by hand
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
    return { players, usPerTick: +((ms / ticks) * 1000).toFixed(1), budgetUsedPct: +(((ms / ticks) / (1000 / 30)) * 100).toFixed(2), bytesOutPerPlayerPerSec: Math.round((bytes / ticks) * 30 / players) };
}

const rows = [];
for (const n of [1, 10, 32, MAX_PLAYERS]) rows.push(await bench(n));
console.table(rows);
process.exit(0);
