import { createTestHarness, type TestHarness } from 'wrangler';
import { fileURLToPath } from 'node:url';

export const workerDir = fileURLToPath(new URL('..', import.meta.url));

/** The real Worker and World DO from wrangler.jsonc, running in workerd. */
export async function startWorld(): Promise<{ server: TestHarness; url: URL }> {
    const server = createTestHarness({ root: workerDir, workers: [{ configPath: './wrangler.jsonc' }] });
    const { url } = await server.listen();
    return { server, url };
}
