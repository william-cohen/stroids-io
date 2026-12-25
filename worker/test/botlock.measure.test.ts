/**
 * Measurements, not tests: run with `MEASURE=1 npx vitest run test/botlock.measure.test.ts` from worker/.
 * 1. What Combat.update costs per tick with 16 bots, beside the whole step.
 * 2. Whether bots complete 2 s locks on a person who keeps moving.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LOCK_TICKS, LockKind, SNAPSHOT_EVERY, TICK_RATE, encodeHello,
} from '@stroids/shared';
import { World } from '../src/World';

// Taken before any test fakes the timers (fake timers freeze performance.now too).
const clock = performance.now.bind(performance);
const run = process.env.MEASURE === '1' ? describe : describe.skip;

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Ship { id: number; ship: { x: number; y: number; alive: boolean; shielded: boolean }; lastBits: number }
interface Internals {
    players: Map<WebSocket, Ship>;
    bots: Set<Ship>;
    combat: { update: (...a: unknown[]) => void; lockOf(p: unknown): { kind: number; id: number; since: number } };
    tick: number;
    stopLoop(): void;
}

async function world(seed: number, people: number) {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockImplementation(rng(seed ^ 0x1234));
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', seed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const w = new World(ctx, { IDLE_TIMEOUT_MS: 1e12 } as never);
    await vi.advanceTimersByTimeAsync(0);
    const internals = w as unknown as Internals;
    for (let i = 0; i < people; i++) {
        const ws = { send() {}, close() {}, readyState: 1 } as unknown as WebSocket;
        w.webSocketMessage(ws, encodeHello(`P${i}`));
    }
    internals.stopLoop();
    return { w, internals };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

run('measure: bots and the lock', () => {
    it('what Combat.update costs per tick with 16 bots', async () => {
        const rows: string[] = ['| people | bots | whole step µs/tick | Combat.update µs/tick | share |', '|---|---|---|---|---|'];
        for (const people of [1, 4]) {
            const { w, internals } = await world(0x5eed, people);
            const random = rng(9);
            let combatMs = 0;
            const update = internals.combat.update.bind(internals.combat);
            internals.combat.update = (...a: unknown[]) => { const t0 = clock(); update(...a); combatMs += clock() - t0; };
            let stepMs = 0;
            const ticks = 30 * TICK_RATE * 5;
            for (let i = 0; i < ticks; i++) {
                if (i % 15 === 0) for (const p of internals.players.values()) p.lastBits = (random() < 0.7 ? INPUT_THRUST : 0) | (random() < 0.3 ? INPUT_LEFT : random() < 0.5 ? INPUT_RIGHT : 0);
                const t0 = clock();
                w.step(++internals.tick);
                stepMs += clock() - t0;
                if (i === 300) { combatMs = 0; stepMs = 0; }
            }
            const n = ticks - 301;
            rows.push(`| ${people} | ${internals.bots.size} | ${((stepMs / n) * 1000).toFixed(1)} | ${((combatMs / n) * 1000).toFixed(1)} | ${((combatMs / stepMs) * 100).toFixed(0)}% |`);
        }
        console.log(rows.join('\n'));
    }, 120_000);

    it('do bots complete 2 s locks on a person who keeps moving?', async () => {
        const MINUTES = 5;
        let started = 0;
        let completed = 0;
        let onBots = 0;
        let onBotsDone = 0;
        let personMinutes = 0;
        const holds: number[] = [];
        const perWorld: string[] = [];
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const { w, internals } = await world(seed, 1);
            const person = [...internals.players.values()][0];
            const random = rng(seed * 77);
            const ships = () => [...internals.bots];
            // Each bot's current lock: who, since, and whether it has been counted complete.
            const held = new Map<Ship, { target: number; since: number; done: boolean }>();
            let s0 = started; let c0 = completed;
            const ticks = MINUTES * 60 * TICK_RATE;
            let nextKeys = 0;
            for (let i = 0; i < ticks; i++) {
                // The person wanders like netsim's `wander`: new keys every 300-900 ms, mostly thrusting.
                if (i >= nextKeys) {
                    const turn = random();
                    person.lastBits = (random() < 0.7 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
                    nextKeys = i + Math.floor((0.3 + random() * 0.6) * TICK_RATE);
                }
                const t = ++internals.tick;
                w.step(t);
                if (t % SNAPSHOT_EVERY) continue;
                if (person.ship.alive) personMinutes += SNAPSHOT_EVERY / TICK_RATE / 60;
                for (const b of ships()) {
                    const lock = internals.combat.lockOf(b);
                    const prev = held.get(b);
                    if (lock.kind !== LockKind.Ship) {
                        if (prev) holds.push(t - prev.since);
                        held.delete(b);
                        continue;
                    }
                    if (!prev || prev.since !== lock.since) {
                        if (prev) holds.push(t - prev.since);
                        const rec = { target: lock.id, since: lock.since, done: false };
                        held.set(b, rec);
                        if (lock.id === person.id) started++;
                        else onBots++;
                    }
                    const rec = held.get(b)!;
                    if (!rec.done && t - rec.since >= LOCK_TICKS) {
                        rec.done = true;
                        if (rec.target === person.id) completed++;
                        else onBotsDone++;
                    }
                }
            }
            perWorld.push(`world ${seed}: ${started - s0} locks on the person begun, ${completed - c0} completed`);
            s0 = started; c0 = completed;
        }
        holds.sort((a, b) => a - b);
        console.log([
            `${perWorld.length} worlds × ${MINUTES} min, 16 bots, one person wandering (keys every 300-900 ms, 70% thrust):`,
            ...perWorld,
            `| | begun | completed (held 2 s) | share | per minute the person is alive |`, `|---|---|---|---|---|`,
            `| bots locking the person | ${started} | ${completed} | ${((completed / Math.max(1, started)) * 100).toFixed(0)}% | ${(started / personMinutes).toFixed(2)} begun, ${(completed / personMinutes).toFixed(2)} completed |`,
            `| bots locking bots | ${onBots} | ${onBotsDone} | ${((onBotsDone / Math.max(1, onBots)) * 100).toFixed(0)}% | |`,
            `lock held (ticks), any target: p50 ${holds[Math.floor(holds.length / 2)]}, p90 ${holds[Math.floor(holds.length * 0.9)]}`,
        ].join('\n'));
        expect(started).toBeGreaterThanOrEqual(0);
    }, 600_000);
});
