/**
 * A whole game in virtual time: the real World (with a fake DO context) and real client
 * Sessions, joined by a simulated network with seeded lag and jitter, frames at 60 fps.
 * Used by netsim.test.ts with vitest's fake timers, so a minute of play takes milliseconds
 * and every run is the same.
 */
import { vi } from 'vitest';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType,
    decodeDied, decodeDropTaken, decodeDrops, decodeEffect, decodeEnter, decodeTop, decodeLeave, decodeMissileGone, decodeRenamed, decodeRockBroken, decodeShot, decodeSnapshot, decodeWelcome,
    encodeHello, encodeInput, encodeRename, messageType,
} from '@stroids/shared';
import { World, type WorldStats } from '../src/World';
import { Session } from '../../client/src/net/Session';
import type { Pose } from '../../client/src/predict/Predictor';

/**
 * Bursts on top of the uniform jitter: every `everyMs` (a random time in the range) the
 * server-to-client direction stalls for `forMs` (also random). Nothing is lost: what was
 * sent during a stall arrives together, in order, when it ends, as on a Wi-Fi hiccup or a
 * mobile handover. No stall starts later than `until` ms after the link was made.
 */
export interface Stalls { everyMs: [number, number]; forMs: [number, number]; until?: number }
export interface NetOptions { lagMs: number; jitterMs: number; seed?: number; stalls?: Stalls }

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * One direction of a link: delay lag/2 ± jitter/2, never reordering, and held back during any stall.
 * A message sent `aside` (Died, Shot, RockBroken, Effect, Drops, DropTaken, MissileGone: the rare ones) draws its jitter from `asideRandom`, so
 * adding such messages doesn't shift the draws for snapshots: a seed stays the same network. One sent `still`
 * (Top: how often it goes depends on who is ranked, which no network setting should change) draws nothing and
 * has no jitter of its own, only the link's lag and the order of the messages around it.
 */
function link(opts: NetOptions, random: () => number, stalls?: Stalls, asideRandom = random) {
    let last = 0;
    const t0 = Date.now();
    const range = ([lo, hi]: [number, number]) => lo + random() * (hi - lo);
    // The stall at or after now: [start, end). Infinity when there are none.
    let stallStart = Infinity;
    let stallEnd = Infinity;
    const schedule = (after: number) => {
        stallStart = after + range(stalls!.everyMs);
        if (stalls!.until !== undefined && stallStart - t0 > stalls!.until) stallStart = stallEnd = Infinity;
        else stallEnd = stallStart + range(stalls!.forMs);
    };
    if (stalls) schedule(t0);
    return (deliver: () => void, aside: boolean | 'still' = false) => {
        const now = Date.now();
        while (now >= stallEnd) schedule(stallEnd);
        const r = aside === 'still' ? 0.5 : aside ? asideRandom() : random();
        last = Math.max(last, now + Math.max(0, opts.lagMs / 2 + (r - 0.5) * opts.jitterMs));
        if (now >= stallStart) last = Math.max(last, stallEnd);
        setTimeout(deliver, last - now);
    };
}

/** The rare messages, whose jitter comes from their own random stream (see `link`). */
const ASIDE = new Set<number>([MsgType.Died, MsgType.Shot, MsgType.RockBroken, MsgType.Effect, MsgType.Drops, MsgType.DropTaken, MsgType.MissileGone, MsgType.Renamed]);

export interface SimClient {
    session: Session;
    pose: Pose;
    bits: number;
    /** Stop running frames (a hidden tab) until `resumeAt`. */
    pausedUntil: number;
    errors: number[];
    ws: WebSocket;
    /** This client's uplink, for a test to send what the Session never would (a Rename). */
    up: (message: ArrayBuffer) => void;
}

/** The asteroid field's seed when a test does not pick one: every run is the same world. */
export const DEFAULT_WORLD_SEED = 0x5eed;
/**
 * True when WORLD_SEED picks the world (a `random` soak, or a seed being replayed). A test whose
 * premise depends on the world (that a wandering ship hits a rock, say) skips with a reason when
 * such a world doesn't meet it, rather than failing; on the fixed default world it is still asserted.
 */
export const WORLD_FROM_ENV = !!process.env.WORLD_SEED;

/**
 * For a soak: `WORLD_SEED=random npx vitest run` gives every `startSim()` that picks no seed a
 * new world (each logs its seed), and `WORLD_SEED=123` pins one, to replay a failure. Unset, every
 * run is the DEFAULT_WORLD_SEED world.
 */
function worldSeed(): number {
    const v = process.env.WORLD_SEED;
    if (v === undefined || v === '') return DEFAULT_WORLD_SEED;
    return v === 'random' ? crypto.getRandomValues(new Uint32Array(1))[0] : Number(v) >>> 0;
}

/**
 * `asteroids: 0` gives an empty sky, for tests of flight alone (a ship flying circles for 30 s would hit a rock).
 * `seed` is the asteroid field's seed (the World picks a random one when it has none stored, which
 * made a test that holds for most fields fail for a few: pass the seed that failed to replay it).
 */
export async function startSim(simOpts: { asteroids?: number; seed?: number; bots?: number } = {}) {
    const worldSeedNow = simOpts.seed ?? worldSeed();
    if (process.env.WORLD_SEED === 'random') console.log('world seed', worldSeedNow);
    // The World spawns ships at a random heading: seed it, so a run is the same every time.
    vi.spyOn(Math, 'random').mockImplementation(rng(0x5eed));
    // A World that finds its epoch and seed in storage keeps them, so storing ours is how to choose the field.
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', worldSeedNow]]);
    const sockets: unknown[] = [];
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => sockets,
        acceptWebSocket: (ws: unknown) => sockets.push(ws),
    } as unknown as DurableObjectState;
    const world = new World(ctx, { BOTS: simOpts.bots ?? 0 } as never, Date.now, simOpts.asteroids);
    await vi.advanceTimersByTimeAsync(0);

    // A stall: until `stalledUntil` the World runs nothing. Its tick timer and every message
    // that reaches it wait in `held`, in the order they came, and all run when it ends,
    // as a Durable Object's queued events would.
    // `wakeLast` runs the held tick after the messages instead, the other order a runtime might pick.
    let stalledUntil = 0;
    const held: (() => void)[] = [];
    const toWorld = (f: () => void) => (Date.now() < stalledUntil ? held.push(f) : f());
    const w = world as unknown as { wake: () => void };
    const wake = w.wake;
    w.wake = () => (Date.now() < stalledUntil ? held.push(wake) : wake());
    function stall(ms: number, { wakeLast = false } = {}): void {
        stalledUntil = Date.now() + ms;
        setTimeout(() => {
            const all = held.splice(0);
            const last = wakeLast ? all.find((f) => f === wake) : undefined;
            for (const f of all) if (f !== last) f();
            last?.();
        }, ms);
    }

    const clients: SimClient[] = [];

    function join(opts: NetOptions, name = 'sim'): SimClient {
        const random = rng(opts.seed ?? 1);
        const up = link(opts, random);
        const down = link(opts, random, opts.stalls, rng((opts.seed ?? 1) ^ 0x9e3779b9));
        const c: SimClient = {
            up: undefined as never, session: undefined as never, pose: { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false }, bits: 0, pausedUntil: 0, errors: [], ws: undefined as never,
        };
        const ws = {
            send(data: ArrayBuffer | Uint8Array) {
                const copy = (data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0))).buffer;
                down(() => {
                    const type = messageType(copy);
                    if (type === MsgType.Welcome) c.session.onWelcome(decodeWelcome(copy)!, Date.now() - helloAt, Date.now());
                    if (type === MsgType.Enter) c.session.onEnter(decodeEnter(copy)!);
                    if (type === MsgType.Leave) c.session.onLeave(decodeLeave(copy)!);
                    if (type === MsgType.Died) c.session.onDied(decodeDied(copy)!);
                    if (type === MsgType.Top) c.session.onTop(decodeTop(copy)!);
                    if (type === MsgType.Renamed) c.session.onRenamed(decodeRenamed(copy)!);
                    if (type === MsgType.Shot) c.session.onShot(decodeShot(copy)!);
                    if (type === MsgType.RockBroken) c.session.onRockBroken(decodeRockBroken(copy)!);
                    if (type === MsgType.Effect) c.session.onEffect(decodeEffect(copy)!);
                    if (type === MsgType.MissileGone) c.session.onMissileGone(decodeMissileGone(copy)!);
                    if (type === MsgType.Drops) c.session.onDrops(decodeDrops(copy)!);
                    if (type === MsgType.DropTaken) c.session.onDropTaken(decodeDropTaken(copy)!);
                    if (type === MsgType.Snapshot) {
                        c.session.onSnapshot(decodeSnapshot(copy)!, Date.now());
                        c.errors.push(c.session.predictor.lastError);
                    }
                }, messageType(copy) === MsgType.Top ? 'still' : ASIDE.has(messageType(copy)!));
            },
            close() {},
            readyState: 1,
        } as unknown as WebSocket;
        sockets.push(ws);
        c.session = new Session((seq, tick, bits, viewLag) => {
            const msg = encodeInput(seq, tick, bits, viewLag);
            up(() => toWorld(() => world.webSocketMessage(ws, msg)));
        }, simOpts.asteroids);
        c.ws = ws;
        c.up = (message) => up(() => toWorld(() => world.webSocketMessage(ws, message)));
        const helloAt = Date.now();
        const hello = encodeHello(name);
        up(() => toWorld(() => world.webSocketMessage(ws, hello)));

        let last = Date.now();
        setInterval(() => {
            const now = Date.now();
            if (now < c.pausedUntil) return;
            c.session.frame(now, now - last, c.bits, c.pose);
            last = now;
        }, 1000 / 60);
        clients.push(c);
        return c;
    }

    /** The client asks to be called `name` (the Game sends the same Rename). */
    function rename(c: SimClient, name: string): void {
        c.up(encodeRename(name));
    }

    /** Change the held keys every 300-900 ms, as a player might. */
    function wander(c: SimClient, seed: number) {
        const random = rng(seed);
        const next = () => {
            const turn = random();
            c.bits = (random() < 0.7 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
            setTimeout(next, 300 + random() * 600);
        };
        next();
    }

    /**
     * A bare socket the test drives itself; `closed` records the World closing it and
     * `received` the frames the World sent it, each a copy, oldest first.
     */
    function rawSocket() {
        const sock = {
            closed: undefined as { code: number; reason: string } | undefined,
            received: [] as ArrayBuffer[],
            ws: undefined as unknown as WebSocket,
            send: (msg: ArrayBuffer) => world.webSocketMessage(sock.ws, msg),
        };
        sock.ws = {
            send(data: ArrayBuffer | Uint8Array) {
                sock.received.push((data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0))).buffer);
            },
            close(code: number, reason: string) {
                sock.closed = { code, reason };
                (sock.ws as { readyState: number }).readyState = 2;
            },
            readyState: 1,
        } as unknown as WebSocket;
        sockets.push(sock.ws);
        return sock;
    }

    /** Put a client's ship somewhere (and stop it), as if it had flown there. */
    function place(c: SimClient, x: number, y: number): void {
        const players = (world as unknown as { players: Map<WebSocket, { ship: { x: number; y: number; vx: number; vy: number } }> }).players;
        const ship = players.get(c.ws)!.ship;
        ship.x = x; ship.y = y; ship.vx = 0; ship.vy = 0;
    }

    return {
        world, join, rename, wander, rawSocket, place, stall,
        stats: (): WorldStats => world.getStats(),
        run: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    };
}
