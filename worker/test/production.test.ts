import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { MsgType, decodeWelcome, encodeHello } from '@stroids/shared';
import type { Env } from '../src/World';
import { startWorld, workerDir } from './harness';
import { WORLD_NAME } from '../src/placement';

/** Open /ws as if from `ip` (Cloudflare sets CF-Connecting-IP; here we do). Resolves with the socket, or the failure. */
async function open(base: URL, ip?: string): Promise<{ ws: WebSocket } | { failed: true }> {
    const url = new URL('/ws', base.href.replace(/^http/, 'ws')).href;
    // Node's WebSocket (undici) takes request headers as an init option.
    const ws = new WebSocket(url, { headers: ip ? { 'CF-Connecting-IP': ip } : {} } as never);
    ws.binaryType = 'arraybuffer';
    return new Promise((resolve) => {
        ws.addEventListener('open', () => resolve({ ws }), { once: true });
        ws.addEventListener('error', () => resolve({ failed: true }), { once: true });
    });
}

/** Open, say Hello and wait for the Welcome: a real player. */
async function join(base: URL, ip?: string): Promise<WebSocket | undefined> {
    const r = await open(base, ip);
    if ('failed' in r) return undefined;
    r.ws.send(encodeHello('Prod'));
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no welcome')), 5000);
        r.ws.addEventListener('message', (e) => {
            const data = e.data as ArrayBuffer;
            if (new Uint8Array(data)[0] === MsgType.Welcome && decodeWelcome(data)) {
                clearTimeout(timer);
                resolve();
            }
        });
    });
    return r.ws;
}

const closeAll = (sockets: Array<WebSocket | undefined>) => sockets.forEach((ws) => ws?.close());

describe('production (ENV=production, cap 2 per IP)', () => {
    let server: TestHarness;
    let url: URL;
    beforeAll(async () => {
        server = createTestHarness({
            root: workerDir,
            // No ENV override: the wrangler.jsonc value must be the production one.
            workers: [{ configPath: './wrangler.jsonc', vars: { MAX_CONNECTIONS_PER_IP: 2, BOTS: 0 } }],
        });
        ({ url } = await server.listen());
    });
    afterAll(() => server?.close());

    it('wrangler.jsonc defaults to ENV=production', async () => {
        const env = await server.getWorker<Env>().getEnv();
        expect(env.ENV).toBe('production');
    });

    it('the dev stats endpoint is off', async () => {
        const env = await server.getWorker<Env>().getEnv();
        const res = await env.WORLD.get(env.WORLD.idFromName(WORLD_NAME)).fetch('http://world/__stats');
        expect(res.status).toBe(426);
        expect(res.headers.get('content-type')).not.toMatch(/json/);
    });

    it('turns away a third socket from one IP with 429, and lets other IPs in', async () => {
        const a1 = await join(url, '203.0.113.1');
        const a2 = await join(url, '203.0.113.1');
        expect(a1 && a2).toBeTruthy();
        // A raw HTTP request shows the status the browser would get on the handshake.
        const env = await server.getWorker<Env>().getEnv();
        const res = await env.WORLD.get(env.WORLD.idFromName(WORLD_NAME)).fetch('http://world/ws', {
            headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '203.0.113.1' },
        });
        expect(res.status).toBe(429);
        expect(await open(url, '203.0.113.1')).toEqual({ failed: true });
        const b = await join(url, '203.0.113.2');
        expect(b).toBeTruthy();
        closeAll([a1, a2, b]);
    });

    it('counts sockets that have not said Hello, and frees the slot when one closes', async () => {
        const first = await open(url, '203.0.113.3');
        const second = await open(url, '203.0.113.3');
        expect('ws' in first && 'ws' in second).toBe(true);
        expect(await open(url, '203.0.113.3')).toEqual({ failed: true });
        if ('ws' in first) first.ws.close();
        // The close reaches the object a moment later: try until the slot is free.
        let reopened: Awaited<ReturnType<typeof open>> = { failed: true };
        for (let i = 0; i < 50 && 'failed' in reopened; i++) {
            reopened = await open(url, '203.0.113.3');
            if ('failed' in reopened) await new Promise((r) => setTimeout(r, 40));
        }
        expect('ws' in reopened).toBe(true);
        closeAll([second, reopened].map((r) => ('ws' in r ? r.ws : undefined)));
    });

    it('does not cap a request without CF-Connecting-IP: unknown callers never share one bucket', async () => {
        // Straight to the object, past the entry point (the local runtime gives every request 127.0.0.1).
        const env = await server.getWorker<Env>().getEnv();
        const world = env.WORLD.get(env.WORLD.idFromName(WORLD_NAME));
        const statuses: number[] = [];
        const sockets: WebSocket[] = [];
        for (let i = 0; i < 4; i++) {
            const res = await world.fetch('http://world/ws', { headers: { Upgrade: 'websocket' } });
            statuses.push(res.status);
            if (res.webSocket) {
                res.webSocket.accept();
                sockets.push(res.webSocket as unknown as WebSocket);
            }
        }
        expect(statuses).toEqual([101, 101, 101, 101]);
        closeAll(sockets);
    });
});

describe('development (ENV=development)', () => {
    let server: TestHarness;
    let url: URL;
    beforeAll(async () => ({ server, url } = await startWorld()));
    afterAll(() => server?.close());

    it('has the stats endpoint, and no cap even with a header', async () => {
        const env = await server.getWorker<Env>().getEnv();
        expect(env.ENV).toBe('development');
        const stats = await env.WORLD.get(env.WORLD.idFromName(WORLD_NAME)).fetch('http://world/__stats');
        expect(stats.status).toBe(200);
        const sockets = await Promise.all(Array.from({ length: 6 }, () => join(url, '203.0.113.9')));
        expect(sockets.every(Boolean)).toBe(true);
        closeAll(sockets);
    });
});
