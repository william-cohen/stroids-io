// Time World.step (inputs, physics, snapshot encode + send) for 1..MAX_PLAYERS players, in Node.
// workerd freezes timers during execution, so tick time can't be measured inside the DO.
// Run: npx tsx scripts/bench-tick.ts           (BOTS=18 npx tsx scripts/bench-tick.ts: with bots)
// LAYOUT=clumped packs the people into 1200 x 1200 in the middle (a crowd: every ship in view and lock range of
// many), instead of where they spawn. VIEW_LAG=n is what each person's inputs report (#88; default 8).
// The clock moves a tick per tick, and each person sends an input every 10 ticks, about what a player
// steering sends, so nobody idles out or hits the rate limit: the "kicked" column says so.
import { TICK_MS, encodeHello, encodeInput } from '@stroids/shared';
import { MAX_PLAYERS, World } from '../src/World';

/** Math.random, seeded, so every run (and a run on another tree) spawns the same world. */
function seedRandom(seed: number): void {
    let a = seed >>> 0;
    Math.random = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

async function bench(players: number, ticks = 3000, bots = 0, layout = 'spread', viewLag = 8) {
    seedRandom(players);
    let now = 1_766_448_000_000;
    // A fixed asteroid seed and epoch, so the same rocks every run.
    const stored = new Map<string, number>([['seed', 0x5eed], ['epochMs', now]]);
    const ctx = {
        storage: { get: async (k: string) => stored.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { BOTS: 0 } as never, () => now);
    await new Promise((r) => setTimeout(r, 0)); // the constructor's storage reads
    let bytes = 0;
    const sockets = Array.from({ length: players }, () => ({ send: (d: Uint8Array) => { bytes += d.byteLength; }, close() {}, readyState: 1 }) as unknown as WebSocket);
    for (const ws of sockets) world.webSocketMessage(ws, encodeHello('bench'));
    const w = world as unknown as {
        tick: number; stopLoop(): void; brains?: { target: number; sync(people: number): void };
        players: Map<WebSocket, { ship: { x: number; y: number } }>;
    };
    w.stopLoop(); // drive ticks by hand
    if (layout === 'clumped') {
        let i = 0;
        for (const p of w.players.values()) { p.ship.x = 4400 + ((i * 97) % 1200); p.ship.y = 4400 + ((i * 61) % 1200); i++; }
    }
    // The World gives a crowd fewer bots (BOT_TARGET less one per person past four), so to cost 18 bots among 100 people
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
            // Thrust and turn now and then (thrust ends spawn protection), stamped a tick ahead.
            if (i % 10 === 0) sockets.forEach((ws, k) => world.webSocketMessage(ws, encodeInput(seq, t + 1, [1, 3, 5, 0][(seq + k) % 4], viewLag)));
            now += TICK_MS;
            w.tick = t;
            world.step(t);
        }
        return performance.now() - t0;
    };
    time(300); // warm up
    bytes = 0;
    const ms = time(ticks);
    const st = world.getStats();
    return {
        players: st.players, bots, usPerTick: +((ms / ticks) * 1000).toFixed(1), budgetUsedPct: +(((ms / ticks) / (1000 / 30)) * 100).toFixed(2),
        bytesOutPerPlayerPerSec: Math.round((bytes / ticks) * 30 / players), othersPerSnapshot: +(st.othersSent / Math.max(1, st.snapshotsSent)).toFixed(1), kicked: st.kicked,
    };
}

// BOTS=16 adds bots to every row (the World reads it; a World without bots ignores it).
const bots = Number(process.env.BOTS ?? 0);
const layout = process.env.LAYOUT ?? 'spread';
const viewLag = Number(process.env.VIEW_LAG ?? 8);
const rows = [];
for (const n of [1, 4, 10, 32, 100, MAX_PLAYERS]) rows.push(await bench(n, 3000, bots, layout, viewLag));
console.table(rows);
process.exit(0);
