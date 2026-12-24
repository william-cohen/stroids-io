import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { GOLDEN_10K, GOLDEN_LIFE_10K, lifeReplay, scriptedReplay } from '../../shared/test/scriptedReplay';
import { workerDir } from './harness';

let server: TestHarness;
beforeAll(async () => {
    server = createTestHarness({
        root: workerDir,
        workers: [{ config: { name: 'replay', main: './test/replay.worker.ts', compatibility_date: '2026-12-23' } }],
    });
    await server.listen();
});
afterAll(() => server?.close());

it('the 10,000-tick replays give the same golden hash in workerd as in Node', async () => {
    const res = await server.fetch('/');
    expect(res.headers.get('x-runtime')).toBe('Cloudflare-Workers');
    const [workerd, workerdLife] = (await res.text()).split(',').map(Number);
    expect(workerd.toString(16)).toBe(GOLDEN_10K.toString(16));
    expect(scriptedReplay(10_000)).toBe(workerd);
    // Collisions, deaths, respawn points and score too.
    expect(workerdLife.toString(16)).toBe(GOLDEN_LIFE_10K.toString(16));
    expect(lifeReplay(10_000)).toBe(workerdLife);
});
