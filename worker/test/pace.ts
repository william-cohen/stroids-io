/**
 * Measuring the pace of drops (#77): the real World, stepped by hand in virtual time, with one idle
 * person (so the bots run) and bots that fly, fight and forage. How long a forager takes to hold its
 * first and its third upgrade, and how many drops the world makes and from where.
 *
 * Used by pace.test.ts. `PACE_WORLDS=20 PACE_SECONDS=400 npx vitest run test/pace.test.ts` is the report
 * in the PR; unset, a short smoke run.
 */
import { vi } from 'vitest';
import { TICK_RATE, encodeHello, heldUpgrades, type ShipState } from '@stroids/shared';
import { World } from '../src/World';

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Ship { id: number; ship: ShipState; name: string }
interface Inside {
    everyone: Set<Ship>;
    bots: Set<Ship>;
    combat: { stats: { shots: number; hits: number; rocks: number; wide: number; kills: number } };
    drops: { stats: { fromRocks: number; fromKills: number; taken: number; expired: number }; list: readonly unknown[] };
    brains: { temperOf(h: Ship): { forager?: boolean } | undefined; stats: Record<string, number> };
    stopLoop(): void;
}

/** One life of a ship: when it began and when it first held 1 and 3 upgrades (seconds from spawn; null if it never did). */
export interface Life { botId: number; start: number; first: number | null; third: number | null; seconds: number; died: boolean; kind: 'forager' | 'other' }

export interface WorldResult {
    seed: number;
    seconds: number;
    lives: Life[];
    shots: number;
    kills: number;
    /** Kills of a bot by a bot, and of or by a person (the idle person is never shot: spawn protected). */
    fromRocks: number;
    fromKills: number;
    taken: number;
    expired: number;
    /** Most drops lying about at once, and the mean over time. */
    maxDrops: number;
    meanDrops: number;
    /** Bots that held at least one upgrade, as a mean over time (share of bots). */
    meanUpgraded: number;
    /** Special rocks that were gone (broken, not back yet) at the end. */
    specialsGone: number;
    /** Per forager: seconds from the start until it first held an upgrade, and until one of its lives held three. */
    joinToFirst: Array<number | null>;
    joinToThird: Array<number | null>;
}

export interface PaceOptions {
    seed: number;
    /** Sim seconds to run after a 5 s settle. */
    seconds: number;
    bots: number;
    /** How many of the bots forage (hunt special rocks): a number, or 'all'. */
    foragers?: number | 'all';
    /** Make no bot a forager, whatever its roll. */
    noForagers?: boolean;
}

/** Run one world and measure it. */
export async function runWorld(opts: PaceOptions): Promise<WorldResult> {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockImplementation(rng(opts.seed ^ 0x9e3779b9));
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', opts.seed >>> 0]]);
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    try {
        const world = new World(ctx, { BOTS: opts.bots } as never);
        await vi.advanceTimersByTimeAsync(0);
        const w = world as unknown as Inside;
        const ws = { send() {}, close() {}, readyState: 1 } as unknown as WebSocket;
        world.webSocketMessage(ws, encodeHello('idle'));
        w.stopLoop();

        const foragers = new Set<Ship>();
        const forage = opts.foragers ?? 0;
        let n = 0;
        for (const b of w.bots) {
            if (opts.noForagers) { const tp = w.brains.temperOf(b); if (tp) tp.forager = false; }
            if (forage === 'all' || n < forage) {
                foragers.add(b);
                const temper = w.brains.temperOf(b);
                if (temper) temper.forager = true;
            }
            n++;
        }

        let tick = 0;
        const step = (ticks: number) => { for (let i = 0; i < ticks; i++) world.step(++tick); };
        step(5 * TICK_RATE);

        const startTick = tick;
        const lives: Life[] = [];
        interface Track { start: number; first: number | null; third: number | null; alive: boolean }
        const tracks = new Map<Ship, Track>();
        const firstEver = new Map<Ship, number>();
        const thirdEver = new Map<Ship, number>();
        const close = (b: Ship, tr: Track, died: boolean, now: number) => {
            lives.push({
                botId: b.id, start: (tr.start - startTick) / TICK_RATE, first: tr.first, third: tr.third,
                seconds: (now - tr.start) / TICK_RATE, died, kind: foragers.has(b) ? 'forager' : 'other',
            });
        };
        let dropSamples = 0;
        let dropSum = 0;
        let maxDrops = 0;
        let upgradedSum = 0;
        const total = Math.round(opts.seconds * TICK_RATE);
        for (let done = 0; done < total; done += 3) {
            step(3);
            for (const b of w.bots) {
                let tr = tracks.get(b);
                const s = b.ship;
                if (!tr) {
                    tr = { start: s.alive ? Math.max(startTick, s.respawnTick) : tick, first: null, third: null, alive: s.alive };
                    tracks.set(b, tr);
                }
                if (tr.alive && !s.alive) {
                    close(b, tr, true, tick);
                    tr.alive = false;
                } else if (!tr.alive && s.alive) {
                    tr = { start: tick, first: null, third: null, alive: true };
                    tracks.set(b, tr);
                }
                if (s.alive) {
                    const held = heldUpgrades(s).length;
                    if (held >= 1 && tr.first === null) {
                        tr.first = (tick - tr.start) / TICK_RATE;
                        if (!firstEver.has(b)) firstEver.set(b, (tick - startTick) / TICK_RATE);
                    }
                    if (held >= 3 && tr.third === null) {
                        tr.third = (tick - tr.start) / TICK_RATE;
                        if (!thirdEver.has(b)) thirdEver.set(b, (tick - startTick) / TICK_RATE);
                    }
                    if (held >= 1) upgradedSum++;
                }
            }
            dropSamples++;
            dropSum += w.drops.list.length;
            maxDrops = Math.max(maxDrops, w.drops.list.length);
        }
        for (const [b, tr] of tracks) if (tr.alive) close(b, tr, false, tick);
        const field = (world as unknown as { lives: { index: { field: { brokenFrom: Float64Array; backAt: Float64Array; count: number } } } }).lives.index.field;
        let specialsGone = 0;
        for (let i = 0; i < field.count; i += 6) if (field.brokenFrom[i] <= tick && tick < field.backAt[i]) specialsGone++;
        const botCount = Math.max(1, w.bots.size);
        return {
            seed: opts.seed, seconds: opts.seconds, lives,
            shots: w.combat.stats.shots, kills: w.combat.stats.kills,
            fromRocks: w.drops.stats.fromRocks, fromKills: w.drops.stats.fromKills, taken: w.drops.stats.taken, expired: w.drops.stats.expired,
            maxDrops, meanDrops: dropSum / Math.max(1, dropSamples),
            meanUpgraded: upgradedSum / Math.max(1, dropSamples) / botCount,
            specialsGone,
            joinToFirst: [...foragers].map((b) => firstEver.get(b) ?? null),
            joinToThird: [...foragers].map((b) => thirdEver.get(b) ?? null),
        };
    } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
    }
}

export function median(xs: number[]): number | null {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}

export function mean(xs: number[]): number | null {
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
