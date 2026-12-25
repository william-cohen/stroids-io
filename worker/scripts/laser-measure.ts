// How dangerous the bots' lasers are, in numbers (#76): the real World in virtual time, stepped by hand, with
// one person flying an ordinary path among the bots. The person is rock-proof (grace every tick) so only bolts
// kill it; it respawns as anyone does, and moves off at once (no spawn shield).
//
//   npx tsx scripts/laser-measure.ts [--worlds 20] [--seconds 300] [--bots 16] [--path cruise,wander]
//
// Prints, per path: bolts fired at the person per minute alive, how they came out, the person's lives (median
// seconds to death by bolt), and the bots' own lives split by what killed them.
import { MsgType, TICK_MS, TICK_RATE, ShotResult, decodeShot, encodeHello, messageType, mulberry32, type ShipState } from '@stroids/shared';
import { World } from '../src/World';

const arg = (name: string, d: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : d;
};
const WORLDS = Number(arg('worlds', '20'));
const SECONDS = Number(arg('seconds', '300'));
const BOTS = Number(arg('bots', '16'));
const PATHS = arg('path', 'cruise,wander').split(',');

interface Internals {
    bots: Set<{ id: number; ship: ShipState }>;
    players: Map<unknown, { id: number; ship: ShipState }>;
    combat: { stats: { kills: number } };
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
    const shots = { at: 0, hit: 0, rock: 0, wide: 0 };
    let me = 0;
    const ws = {
        send(m: ArrayBuffer) {
            if (messageType(m) !== MsgType.Shot) return;
            const s = decodeShot(m)!;
            if (s.aimKind !== 1 || s.aimId !== me) return; // at a ship, and that ship is us
            shots.at++;
            if (s.result === ShotResult.Ship) shots.hit++;
            else if (s.result === ShotResult.Rock) shots.rock++;
            else shots.wide++;
        },
        close() {}, readyState: 1,
    } as unknown as WebSocket;
    world.webSocketMessage(ws, encodeHello('person'));
    w.stopLoop();
    const p = [...w.players.values()][0];
    me = p.id;
    const s = p.ship;
    s.x = 1500 + rand() * 7000;
    s.y = 1500 + rand() * 7000;
    let ang = rand() * Math.PI * 2;
    let turnAt = 0;

    const myLives: number[] = [];
    let openLife = 0;
    let bornAt = 0;
    let aliveTicks = 0;
    const botBorn = new Map<number, number>();
    const botWas = new Map<number, boolean>();
    let botDeaths = 0;
    let botTicks = 0;
    const ticks = SECONDS * TICK_RATE;
    let wasAlive = true;
    for (let t = 1; t <= ticks; t++) {
        now += TICK_MS;
        w.tick = t;
        if (s.alive) {
            if (path === 'cruise') {
                if (s.x < 400 || s.x > 9600 || s.y < 400 || s.y > 9600 || t === 1) ang = Math.atan2(5000 - s.y, 5000 - s.x) + (rand() - 0.5);
                s.vx = Math.cos(ang) * 17;
                s.vy = Math.sin(ang) * 17;
            } else {
                if (t >= turnAt) { ang += (rand() - 0.5) * 2; turnAt = t + 30 + Math.floor(rand() * 120); }
                if (s.x < 800 || s.x > 9200 || s.y < 800 || s.y > 9200) ang = Math.atan2(5000 - s.y, 5000 - s.x);
                s.vx = Math.cos(ang) * 10;
                s.vy = Math.sin(ang) * 10;
            }
            s.angle = Math.round((ang / (Math.PI * 2)) * 4096) & 4095;
            s.shielded = false;
            s.grace = true; // rocks never kill it: only bolts
        }
        world.step(t);
        if (s.alive) {
            s.x = Math.fround(Math.min(10000, Math.max(0, s.x)));
            s.y = Math.fround(Math.min(10000, Math.max(0, s.y)));
            aliveTicks++;
            if (!wasAlive) bornAt = t;
        } else if (wasAlive) myLives.push((t - bornAt) / TICK_RATE);
        wasAlive = s.alive;
        for (const b of w.bots) {
            const alive = b.ship.alive;
            if (alive) botTicks++;
            const was = botWas.get(b.id);
            if (was === undefined) botBorn.set(b.id, t);
            if (was && !alive) botDeaths++;
            if (was === false && alive) botBorn.set(b.id, t);
            botWas.set(b.id, alive);
        }
    }
    if (s.alive) openLife = (ticks - bornAt) / TICK_RATE;
    const myDeaths = myLives.length;
    return { shots, myLives, openLife, myDeaths, aliveMinutes: aliveTicks / TICK_RATE / 60, botDeaths, botKills: w.combat.stats.kills - myDeaths, botMinutes: botTicks / TICK_RATE / 60 };
}

const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const fmt = (n: number, d = 1) => (Number.isFinite(n) ? +n.toFixed(d) : n);
const sum = <T>(rs: T[], f: (r: T) => number) => rs.reduce((a, r) => a + f(r), 0);

for (const path of PATHS) {
    const runs: Array<Awaited<ReturnType<typeof oneWorld>>> = [];
    for (let i = 0; i < WORLDS; i++) runs.push(await oneWorld(0x1000 + i * 7919, path));
    const at = sum(runs, (r) => r.shots.at);
    const mins = sum(runs, (r) => r.aliveMinutes);
    // Every life, the unfinished last one counted as lived so far (a lower bound, as bots-measure does).
    const lives = runs.flatMap((r) => (r.openLife > 0 ? [...r.myLives, r.openLife] : r.myLives));
    const botMinutes = sum(runs, (r) => r.botMinutes);
    console.log(`\n== ${path}: ${WORLDS} worlds x ${SECONDS}s, ${BOTS} bots, one person (rock-proof) ==`);
    console.table({
        'bolts at the person per minute alive': fmt(at / mins, 2),
        'of them: hit / rock / wide': `${sum(runs, (r) => r.shots.hit)} / ${sum(runs, (r) => r.shots.rock)} / ${sum(runs, (r) => r.shots.wide)}`,
        'person: deaths by bolt': sum(runs, (r) => r.myDeaths),
        'person: median s to death by bolt (all lives, unfinished as lived so far)': fmt(median(lives)),
        'person: median s to death, finished lives only': fmt(median(runs.flatMap((r) => r.myLives))),
        'person: worlds with no death by bolt': runs.filter((r) => r.myDeaths === 0).length + ` of ${WORLDS}`,
        'bots: deaths per bot-minute (all causes)': fmt(sum(runs, (r) => r.botDeaths) / botMinutes, 2),
        'bots: of which by bolt': fmt(sum(runs, (r) => r.botKills) / botMinutes, 2),
    });
}
process.exit(0);
