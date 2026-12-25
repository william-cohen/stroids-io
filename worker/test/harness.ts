import { createTestHarness, type TestHarness } from 'wrangler';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

export const workerDir = fileURLToPath(new URL('..', import.meta.url));

// wrangler.jsonc serves ../client/dist, which only exists after a client build.
// The tests don't need the files, only the directory.
mkdirSync(fileURLToPath(new URL('../../client/dist', import.meta.url)), { recursive: true });

/** Socket limits shortened for tests (ms). */
export const TEST_HELLO_TIMEOUT_MS = 1000;
export const TEST_IDLE_TIMEOUT_MS = 2500;

/** The real Worker and World DO from wrangler.jsonc, running in workerd. */
export async function startWorld(): Promise<{ server: TestHarness; url: URL }> {
    const server = createTestHarness({
        root: workerDir,
        workers: [{
            configPath: './wrangler.jsonc',
            vars: { ENV: 'development', BOTS: 0, HELLO_TIMEOUT_MS: TEST_HELLO_TIMEOUT_MS, IDLE_TIMEOUT_MS: TEST_IDLE_TIMEOUT_MS },
        }],
    });
    const { url } = await server.listen();
    return { server, url };
}
