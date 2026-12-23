import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { GOLDEN_10K, scriptedReplay } from '../../shared/test/scriptedReplay';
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

it('the 10,000-tick replay gives the same golden hash in workerd as in Node', async () => {
    const res = await server.fetch('/');
    expect(res.headers.get('x-runtime')).toBe('Cloudflare-Workers');
    const workerd = Number(await res.text());
    expect(workerd.toString(16)).toBe(GOLDEN_10K.toString(16));
    expect(scriptedReplay(10_000)).toBe(workerd);
});
