/**
 * What one person alone meets (#101): the real World with its bots, stepped by hand in virtual time as
 * balance.ts does, and one person on a fake socket. Per world it counts how long until the person first
 * has a bot on screen, how many are on screen on average, the share of time none is, and (for the load)
 * the World's time per tick and the bytes sent to the one person.
 *
 * Used by company.test.ts: `COMPANY_WORLDS=24 COMPANY_SECONDS=300 COMPANY_BOTS=16,22 npx vitest run test/company.test.ts`;
 * unset, a short smoke run.
 */
import { vi } from 'vitest';
import { INPUT_LEFT, INPUT_THRUST, TICK_RATE, encodeHello, type ShipState } from '@stroids/shared';
import { World } from '../src/World';
import { rng } from './balance';

interface Ship { id: number; ship: ShipState }
interface Inside {
    players: Map<unknown, Ship & { inputs: Array<{ tick: number; seq: number; bits: number }> }>;
    bots: Set<Ship>;
    bytesSent: number;
    stopLoop(): void;
}

/** The real clock, taken before the fake timers replace it: tick times are wall-clock. */
const clock = process.hrtime.bigint.bind(process.hrtime);

/** What the person does: nothing, or flies on with a long left turn every so often (a person who is playing). */
export type Mode = 'idle' | 'cruise';

/** Half the screen in game units at the default zoom: a 1280 x 720 window. */
export const SCREEN_HALF = { x: 640, y: 360 };
/** The server sends the ships within this: it is what the person's bytes pay for. */
const VIEW = 1000;

export interface Company {
    seed: number;
    bots: number;
    seconds: number;
    /** Seconds from the person's Hello to the first bot on screen; null if none ever came. */
    firstSeen: number | null;
    /** Bots on screen, averaged over every tick of the run. */
    onScreenMean: number;
    /** Share of ticks with no bot on screen. */
    noneShare: number;
    /** Bots within the server's view of the person, averaged. */
    inViewMean: number;
    /** Wall-clock milliseconds per World.step, over the run. */
    tickMs: number[];
    /** Bytes sent to the person over the run. */
    bytes: number;
}

export async function runCompany(o: { seed: number; seconds: number; bots: number; mode?: Mode; timeTicks?: boolean }): Promise<Company> {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockImplementation(rng(o.seed ^ 0x9e3779b9));
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', o.seed >>> 0]]);
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (x: Record<string, unknown>) => { for (const [k, v] of Object.entries(x)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    try {
        const world = new World(ctx, { BOTS: o.bots, IDLE_TIMEOUT_MS: 1e12 } as never);
        await vi.advanceTimersByTimeAsync(0);
        const w = world as unknown as Inside;
        const ws = { send() {}, close() {}, readyState: 1 } as unknown as WebSocket;
        world.webSocketMessage(ws, encodeHello('idle'));
        w.stopLoop();
        const person = w.players.get(ws)!;

        let tick = (world as unknown as { tick: number }).tick;
        const start = tick;
        const bytes0 = w.bytesSent;
        const total = Math.round(o.seconds * TICK_RATE);
        let first: number | null = null;
        let onScreen = 0;
        let inView = 0;
        let none = 0;
        const tickMs: number[] = [];
        let seq = 0;
        for (let i = 0; i < total; i++) {
            const t = ++tick;
            if (o.mode === 'cruise') {
                // Thrust all the time, and a left turn for a second in every six: a lazy circle through the sky.
                const bits = INPUT_THRUST | (Math.floor((t - start) / TICK_RATE) % 6 === 0 ? INPUT_LEFT : 0);
                person.inputs[t & (person.inputs.length - 1)] = { tick: t, seq: ++seq, bits };
            }
            if (o.timeTicks) {
                const a = clock();
                world.step(t);
                tickMs.push(Number(clock() - a) / 1e6);
            } else world.step(t);
            let here = 0;
            let near = 0;
            const p = person.ship;
            for (const b of w.bots) {
                if (!b.ship.alive) continue;
                const dx = Math.abs(b.ship.x - p.x);
                const dy = Math.abs(b.ship.y - p.y);
                if (dx <= SCREEN_HALF.x && dy <= SCREEN_HALF.y) here++;
                if (dx * dx + dy * dy <= VIEW * VIEW) near++;
            }
            onScreen += here;
            inView += near;
            if (!here) none++;
            else if (first === null) first = (t - start) / TICK_RATE;
        }
        return {
            seed: o.seed, bots: w.bots.size, seconds: o.seconds, firstSeen: first,
            onScreenMean: onScreen / total, noneShare: none / total, inViewMean: inView / total,
            tickMs, bytes: w.bytesSent - bytes0,
        };
    } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    }
}

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
export const median = (xs: number[]): number | null => (xs.length ? sorted(xs)[Math.floor(xs.length / 2)] : null);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const pct = (xs: number[], q: number) => (xs.length ? sorted(xs)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : null);

/** The table's numbers for a set of worlds, one person each. */
export function summarize(rs: Company[]): Record<string, unknown> {
    const firsts = rs.map((r) => r.firstSeen).filter((x): x is number => x !== null);
    const seconds = rs.reduce((a, r) => a + r.seconds, 0);
    const ticks = rs.flatMap((r) => r.tickMs);
    return {
        worlds: rs.length, seconds: rs[0]?.seconds, bots: rs[0]?.bots,
        firstSeenMedian: median(firsts)?.toFixed(1) ?? 'never',
        firstSeenMean: firsts.length ? mean(firsts).toFixed(1) : 'never',
        firstSeenP90: pct(firsts, 0.9)?.toFixed(1) ?? 'never',
        neverSeen: rs.length - firsts.length,
        onScreenMean: +mean(rs.map((r) => r.onScreenMean)).toFixed(3),
        noneShare: +(100 * mean(rs.map((r) => r.noneShare))).toFixed(1) + '%',
        inViewMean: +mean(rs.map((r) => r.inViewMean)).toFixed(2),
        tickMsMean: ticks.length ? +mean(ticks).toFixed(3) : undefined,
        tickMsMedian: ticks.length ? +median(ticks)!.toFixed(3) : undefined,
        tickMsP99: ticks.length ? +pct(ticks, 0.99)!.toFixed(3) : undefined,
        kbPerHour: +((rs.reduce((a, r) => a + r.bytes, 0) / seconds) * 3600 / 1024).toFixed(0),
    };
}
