// How the bots behave, in numbers: the real World in virtual time (no sockets, no timers: stepped by hand),
// with one person who is a ghost (it follows a path we set and cannot die), over many random worlds.
//
//   npx tsx scripts/bots-measure.ts [--worlds 20] [--seconds 300] [--bots 16] [--people 1] [--path cruise|still|wander]
//
// Prints, per path: bot lives (median seconds alive, deaths per bot-minute), how long until the person first has a bot
// within 1000 (VIEW_RADIUS) and within 600 (the lock's range), the gap between meetings (a bot coming within 600 when none
// was), time with 1 or more / 3 or more within 600 (a swarm), and how often a bot with a ship near has one in its front arc.
import { INPUT_THRUST, TICK_MS, TICK_RATE, VIEW_RADIUS, encodeHello, mulberry32, type ShipState } from '@stroids/shared';
import { inFrontArc } from '../src/bots';
import { World } from '../src/World';

const arg = (name: string, d: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : d;
};
const WORLDS = Number(arg('worlds', '20'));
const SECONDS = Number(arg('seconds', '300'));
const BOTS = Number(arg('bots', '16'));
const PEOPLE = Number(arg('people', '1'));
const PATHS = arg('path', 'cruise,still,wander').split(',');
const LOCK_RANGE = 600;

interface Internals {
    bots: Set<{ id: number; ship: ShipState; name: string }>;
    players: Map<unknown, { ship: ShipState }>;
    brains: { stats: Record<string, number>; temperOf(h: unknown): { hunter: boolean } | undefined; lastThought(h: unknown): { t: number; worst: number; soonest: number; lapsed: boolean; mode: string } | undefined };
    stopLoop(): void;
    tick: number;
}

async function oneWorld(worldSeed: number, path: string) {
    const storage = new Map<string, unknown>([['epochMs', 1_766_448_000_000], ['seed', worldSeed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    let now = 1_766_448_000_000;
    const world = new World(ctx, { BOTS, IDLE_TIMEOUT_MS: 1e9 } as never, () => now);
    await new Promise((r) => setTimeout(r, 0));
    const w = world as unknown as Internals;
    const rand = mulberry32(worldSeed ^ 0xface);
    // The people: ghosts on fake sockets.
    const socks = Array.from({ length: PEOPLE }, () => ({ send() {}, close() {}, readyState: 1 }) as unknown as WebSocket);
    for (const ws of socks) world.webSocketMessage(ws, encodeHello('ghost'));
    w.stopLoop();
    const ghosts = [...w.players.values()].map((p) => {
        const g = { ship: p.ship, ang: rand() * Math.PI * 2, turnAt: 0 };
        g.ship.x = 1500 + rand() * 7000;
        g.ship.y = 1500 + rand() * 7000;
        return g;
    });

    const lives: number[] = [];
    const bornAt = new Map<number, number>();
    const wasAlive = new Map<number, boolean>();
    let deaths = 0;
    const why = { lapsed: 0, sawLate: 0, sawNothing: 0, saw: 0 };
    let botTicks = 0;
    let firstView = -1;
    let firstLock = -1;
    let meetings = 0;
    let inRange = false;
    let ticksIn1 = 0;
    let ticksIn3 = 0;
    let maxView = 0;
    let ticksIn4 = 0;
    let sumView = 0;
    let contactTicks = 0;
    let armedTicks = 0;
    const ticks = SECONDS * TICK_RATE;
    for (let t = 1; t <= ticks; t++) {
        now += TICK_MS;
        w.tick = t;
        // Move the ghosts (they ignore the sim's own step: we reset them after it).
        for (const g of ghosts) {
            const s = g.ship;
            if (path === 'cruise') {
                if (s.x < 400 || s.x > 9600 || s.y < 400 || s.y > 9600 || t === 1) g.ang = Math.atan2(5000 - s.y, 5000 - s.x) + (rand() - 0.5);
                s.vx = Math.cos(g.ang) * 17;
                s.vy = Math.sin(g.ang) * 17;
            } else if (path === 'wander') {
                if (t >= g.turnAt) { g.ang += (rand() - 0.5) * 2; g.turnAt = t + 30 + Math.floor(rand() * 120); }
                if (s.x < 800 || s.x > 9200 || s.y < 800 || s.y > 9200) g.ang = Math.atan2(5000 - s.y, 5000 - s.x);
                s.vx = Math.cos(g.ang) * 10;
                s.vy = Math.sin(g.ang) * 10;
            } else { s.vx = 0; s.vy = 0; }
            s.shielded = false;
            s.alive = true;
        }
        void INPUT_THRUST;
        world.step(t);
        for (const g of ghosts) {
            const s = g.ship;
            s.x = Math.fround(Math.min(10000, Math.max(0, s.x))); s.y = Math.fround(Math.min(10000, Math.max(0, s.y)));
            s.alive = true;
        }
        // Lives.
        for (const b of w.bots) {
            const alive = b.ship.alive;
            if (alive) botTicks++;
            const was = wasAlive.get(b.id);
            if (was === undefined) bornAt.set(b.id, t);
            if (was && !alive) {
                lives.push((t - (bornAt.get(b.id) ?? 0)) / TICK_RATE); deaths++;
                const l = w.brains.lastThought(b);
                if (l) { if (l.lapsed) why.lapsed++; else if (l.worst > 0) why.saw++; else why.sawNothing++; }
            }
            if (was === false && alive) bornAt.set(b.id, t);
            wasAlive.set(b.id, alive);
        }
        // Meetings with the first ghost.
        const me = ghosts[0].ship;
        let within = 0;
        let within1000 = 0;
        for (const b of w.bots) {
            if (!b.ship.alive) continue;
            const d = Math.hypot(b.ship.x - me.x, b.ship.y - me.y);
            if (d <= LOCK_RANGE) within++;
            if (d <= VIEW_RADIUS) within1000++;
        }
        if (firstView < 0 && within1000 > 0) firstView = t / TICK_RATE;
        if (firstLock < 0 && within > 0) firstLock = t / TICK_RATE;
        if (within > 0 && !inRange) meetings++;
        inRange = within > 0;
        if (within >= 1) ticksIn1++;
        if (within >= 3) ticksIn3++;
        maxView = Math.max(maxView, within1000);
        if (within1000 >= 4) ticksIn4++;
        sumView += within1000;
        // Front arc.
        const all = [...w.bots, ...[...w.players.values()]];
        for (const b of w.bots) {
            if (!b.ship.alive) continue;
            let near = false;
            let armed = false;
            for (const o of all) {
                if (o === b || !(o as { ship: ShipState }).ship.alive) continue;
                const os = (o as { ship: ShipState }).ship;
                if (Math.hypot(os.x - b.ship.x, os.y - b.ship.y) > LOCK_RANGE) continue;
                near = true;
                if (inFrontArc(b.ship, os.x, os.y)) armed = true;
            }
            if (near) { contactTicks++; if (armed) armedTicks++; }
        }
    }
    // Lives still going count as lived so far (a lower bound).
    for (const b of w.bots) if (b.ship.alive) lives.push((ticks - (bornAt.get(b.id) ?? 0)) / TICK_RATE);
    return {
        lives, deaths, botMinutes: botTicks / TICK_RATE / 60, firstView, firstLock, meetings, ticksIn1, ticksIn3,
        why, ticksIn4, maxView, avgView: sumView / ticks, contactTicks, armedTicks, ticks, stats: w.brains.stats,
        hunters: [...w.bots].filter((b) => w.brains.temperOf(b)?.hunter).length, bots: w.bots.size,
    };
}

const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const fmt = (n: number, d = 1) => (Number.isFinite(n) ? +n.toFixed(d) : n);

for (const path of PATHS) {
    const runs: Array<Awaited<ReturnType<typeof oneWorld>>> = [];
    for (let i = 0; i < WORLDS; i++) runs.push(await oneWorld(0x1000 + i * 7919, path));
    const lives = runs.flatMap((r) => r.lives);
    const deaths = runs.reduce((a, r) => a + r.deaths, 0);
    const minutes = runs.reduce((a, r) => a + r.botMinutes, 0);
    const firstViews = runs.map((r) => (r.firstView < 0 ? Infinity : r.firstView));
    const firstLocks = runs.map((r) => (r.firstLock < 0 ? Infinity : r.firstLock));
    const totalSec = WORLDS * SECONDS;
    const gaps = runs.map((r) => (r.meetings ? SECONDS / r.meetings : Infinity));
    const why = runs.reduce((a, r) => ({ lapsed: a.lapsed + r.why.lapsed, saw: a.saw + r.why.saw, sawNothing: a.sawNothing + r.why.sawNothing, sawLate: 0 }), { lapsed: 0, saw: 0, sawNothing: 0, sawLate: 0 });
    console.log('deaths: last think lapsed / had seen a rock coming / saw nothing:', why.lapsed, why.saw, why.sawNothing);
    const stat = (k: string) => runs.reduce((a, r) => a + (r.stats[k] ?? 0), 0);
    console.log(`\n== ${path}: ${WORLDS} worlds x ${SECONDS}s, ${BOTS} bots target, ${PEOPLE} people (bots in world: ${runs[0].bots}, hunters ${runs[0].hunters}) ==`);
    console.table({
        'median life, s': fmt(median(lives)),
        'p25 life, s': fmt([...lives].sort((a, b) => a - b)[Math.floor(lives.length / 4)]),
        'deaths per bot-minute': fmt(deaths / minutes, 2),
        'first bot within 1000: median s': fmt(median(firstViews)),
        'first bot within 1000: worlds over 20 s': firstViews.filter((v) => v > 20).length + ` of ${WORLDS}`,
        'first bot within 600: median s': fmt(median(firstLocks)),
        'meetings (a bot within 600, none before): mean gap s': fmt(median(gaps)),
        'share of time with a bot within 600': fmt(runs.reduce((a, r) => a + r.ticksIn1, 0) / runs.reduce((a, r) => a + r.ticks, 0), 3),
        'share of time with 3+ within 600': fmt(runs.reduce((a, r) => a + r.ticksIn3, 0) / runs.reduce((a, r) => a + r.ticks, 0), 3),
        'share of time with 4+ within 1000 (a crowd)': fmt(runs.reduce((a, r) => a + r.ticksIn4, 0) / runs.reduce((a, r) => a + r.ticks, 0), 3),
        'mean bots within 1000': fmt(runs.reduce((a, r) => a + r.avgView, 0) / runs.length, 2),
        'max bots within 1000': Math.max(...runs.map((r) => r.maxView)),
        'with a ship near (600): share holding one in the front arc': fmt(runs.reduce((a, r) => a + r.armedTicks, 0) / Math.max(1, runs.reduce((a, r) => a + r.contactTicks, 0)), 3),
        'fights started per bot-minute': fmt(stat('fights') / minutes, 2),
        'dodges per think': fmt(stat('dodges') / Math.max(1, stat('thinks')), 3),
    });
    void totalSec;
}
process.exit(0);
