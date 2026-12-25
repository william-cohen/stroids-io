import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { TICK_RATE, encodeHello } from '@stroids/shared';
import { CLOSE_FULL, type Env, type WorldStats, type WorldTiming } from '../src/World';
import { TestClient } from './client';
import { startWorld, workerDir } from './harness';

type Stats = WorldStats & { timing: WorldTiming };

describe('development: GET /stats, for the load test', () => {
    let server: TestHarness;
    let url: URL;
    beforeAll(async () => ({ server, url } = await startWorld()));
    afterAll(() => server?.close());

    it('gives the counters and the tick timings through the Worker', async () => {
        const a = await TestClient.join(url, 'A');
        const b = await TestClient.join(url, 'B');
        await a.until(() => a.snapshots.length > 20);
        const res = await fetch(new URL('/stats?ticks=30', url));
        expect(res.status).toBe(200);
        const stats = (await res.json()) as Stats;
        expect(stats.players).toBe(2);
        expect(stats.sockets).toBe(2);
        expect(stats.timing.ticks).toBe(30);
        // One sample per tick: every tick since the loop began is in the window.
        expect(stats.timing.tickMs.n).toBe(30);
        expect(stats.timing.snapshotMs.n).toBe(15);
        expect(stats.timing.tickMs.max).toBeLessThan(1000);
        expect(stats.timing.bytesPerTick.mean).toBeGreaterThan(0);
        expect(stats.timing.bytesSent).toBeGreaterThanOrEqual(stats.snapshotBytes);
        expect(stats.timing.maxPlayers).toBeGreaterThan(0);
        expect(stats.ticksRun).toBeGreaterThanOrEqual(TICK_RATE / 2);
        await Promise.all([a.close(), b.close()]);
    });
});

describe('production: no stats route', () => {
    let server: TestHarness;
    let url: URL;
    beforeAll(async () => {
        server = createTestHarness({ root: workerDir, workers: [{ configPath: './wrangler.jsonc' }] });
        ({ url } = await server.listen());
    });
    afterAll(() => server?.close());

    it('answers /stats with 404, and the World has no /__stats either', async () => {
        const env = await server.getWorker<Env>().getEnv();
        expect(env.ENV).toBe('production');
        const res = await fetch(new URL('/stats', url));
        expect(res.status).toBe(404);
        expect(await res.text()).not.toMatch(/tickMs/);
    });
});

describe('MAX_PLAYERS', () => {
    let server: TestHarness;
    let url: URL;
    beforeAll(async () => {
        server = createTestHarness({
            root: workerDir,
            workers: [{ configPath: './wrangler.jsonc', vars: { ENV: 'development', MAX_PLAYERS: 2, BOTS: 0 } }],
        });
        ({ url } = await server.listen());
    });
    afterAll(() => server?.close());

    it('is read from the environment: the cap-th player gets in and the next is told the world is full', async () => {
        const a = await TestClient.join(url, 'A');
        const b = await TestClient.join(url, 'B');
        const stats = (await (await fetch(new URL('/stats', url))).json()) as Stats;
        expect(stats.timing.maxPlayers).toBe(2);
        const c = await TestClient.connect(url);
        c.send(encodeHello('C'));
        expect((await c.until(() => c.closed)).code).toBe(CLOSE_FULL);
        await Promise.all([a.close(), b.close()]);
    });
});
