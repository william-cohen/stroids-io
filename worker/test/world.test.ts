import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { TestHarness } from 'wrangler';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType, NO_INPUT_LEAD, TICK_MS,
    copyShip, createShip, encodeHello, makeField, makeNearIndex, shipHitsAsteroid, stepPlayer, type Snapshot,
} from '@stroids/shared';
import { devSpawnFrom, type Env, type WorldStats } from '../src/World';
import { MSG_BURST } from '../src/World';
import { TEST_HELLO_TIMEOUT_MS, TEST_IDLE_TIMEOUT_MS, startWorld } from './harness';
import { TestClient } from './client';
import { WORLD_NAME } from '../src/placement';

let server: TestHarness;
let url: URL;
const clients: TestClient[] = [];

beforeAll(async () => ({ server, url } = await startWorld()));
afterAll(() => server?.close());
afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await until(async () => (await stats()).players === 0);
});

async function join(name = 'Test'): Promise<TestClient> {
    const c = await TestClient.join(url, name);
    clients.push(c);
    return c;
}

async function stats(): Promise<WorldStats> {
    const env = await server.getWorker<Env>().getEnv();
    const res = await env.WORLD.get(env.WORLD.idFromName(WORLD_NAME)).fetch('http://world/__stats');
    return res.json();
}

async function until(check: () => Promise<boolean>, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 20));
    }
}

/**
 * The close code a kicked client sees. The close frame arrives at once, but under the
 * local runtime the closing handshake doesn't always finish (always for a close from
 * alarm(); for a flooder whose reply is queued behind its own frames), and then Node
 * fires 'close' only after its own 10 s closing timeout. So wait that long for the code;
 * callers check promptness on the server side.
 */
async function closeCode(c: TestClient): Promise<number> {
    return (await c.until(() => c.closed, 15_000)).code;
}

/** Replay the server's rule locally: each tick applies its own input, or repeats the last. */
function replay(c: TestClient, from: Snapshot, to: number, inputs: Map<number, number>, lastBits = 0) {
    const s = copyShip(from.you, createShip(0, 0));
    const index = makeNearIndex(makeField(c.welcome!.seed));
    for (let t = from.tick + 1; t <= to; t++) {
        lastBits = inputs.get(t) ?? lastBits;
        stepPlayer(s, lastBits, t, index, c.welcome!.you);
    }
    return s;
}

describe('the Worker', () => {
    it('answers 426 to a plain GET /ws; other paths are static assets', async () => {
        expect((await server.fetch('/ws')).status).toBe(426);
        // With a client build the SPA serves index.html for any path; without one, 404.
        const built = existsSync(new URL('../../client/dist/index.html', import.meta.url));
        const res = await server.fetch('/nope');
        expect(res.status).toBe(built ? 200 : 404);
        if (built) expect(res.headers.get('content-type')).toContain('text/html');
    });
});

describe('World', () => {
    it('hello -> welcome with the world clock, then snapshots at 15 Hz', async () => {
        const c = await join('Ada');
        const w = c.welcome!;
        expect(w.you).toBeGreaterThan(0);
        expect(Math.abs(w.tick - (Date.now() - w.epochMs) / TICK_MS)).toBeLessThan(5);
        const first = await c.snapshotAt(0);
        const later = await c.snapshotAt(first.tick + 10);
        expect(later.tick - first.tick).toBe(10);
        expect(c.snapshots.every((s) => s.tick % 2 === 0)).toBe(true);
        expect(first.inputLead).toBe(NO_INPUT_LEAD);
        expect(first.others).toEqual([]);
        expect((await stats()).loopRunning).toBe(true);
    });

    it('applies each input at exactly the tick it is stamped with', async () => {
        const c = await join();
        const start = await c.snapshotAt(0);
        const inputs = new Map<number, number>();
        let lastSeq = 0;
        for (let t = start.tick + 4; t <= start.tick + 30; t++) {
            const bits = t < start.tick + 12 ? INPUT_THRUST | INPUT_RIGHT : t < start.tick + 20 ? INPUT_LEFT : INPUT_THRUST;
            inputs.set(t, bits);
            lastSeq = c.input(t, bits);
        }
        const end = await c.snapshotAt(start.tick + 40);
        expect(end.you).toEqual(replay(c, start, end.tick, inputs));
        expect(end.ackSeq).toBe(lastSeq);
        const leads = c.snapshots.filter((s) => s.tick > start.tick && s.inputLead !== NO_INPUT_LEAD).map((s) => s.inputLead);
        expect(leads.length).toBeGreaterThan(0);
        expect(Math.min(...leads)).toBeGreaterThan(0);
    });

    it('drops an input that arrives after its tick, repeats the last one and reports the lateness', async () => {
        const c = await join();
        const s0 = await c.snapshotAt(0);
        const onTime = s0.tick + 4;
        c.input(onTime, INPUT_RIGHT);
        const s1 = await c.snapshotAt(onTime + 2);
        const before = (await stats()).droppedLate;
        c.input(s1.tick - 1, INPUT_THRUST); // already stepped
        const s2 = await c.until(() => c.snapshots.find((s) => s.tick > s1.tick && s.inputLead !== NO_INPUT_LEAD));
        expect(s2.inputLead).toBeLessThanOrEqual(0);
        expect((await stats()).droppedLate).toBe(before + 1);
        // The thrust never happened: the ship kept turning right.
        expect(s2.you).toEqual(replay(c, s1, s2.tick, new Map(), INPUT_RIGHT));
        expect(s2.you.thrusting).toBe(false);
    });

    it('spawns clear of rocks and alive', async () => {
        const c = await join();
        const s = await c.snapshotAt(0);
        expect(s.you.alive).toBe(true);
        expect(shipHitsAsteroid(s.you, makeNearIndex(makeField(c.welcome!.seed)), s.tick)).toBe(false);
    });

    it('honours ?spawn= in development (as here) and only there', async () => {
        const c = await TestClient.join(url, 'Test', '/ws?spawn=1234,4321');
        clients.push(c);
        const s = await c.snapshotAt(0);
        expect([s.you.x, s.you.y]).toEqual([1234, 4321]);
        const ws = 'http://world/ws?spawn=1234,4321';
        expect(devSpawnFrom({ ENV: 'development' } as Env, ws)).toEqual({ x: 1234, y: 4321 });
        expect(devSpawnFrom({ ENV: 'production' } as Env, ws)).toBeUndefined();
        expect(devSpawnFrom({} as Env, ws)).toBeUndefined();
        expect(devSpawnFrom({ ENV: 'development' } as Env, 'http://world/ws?spawn=1,99999')).toBeUndefined();
        expect(devSpawnFrom({ ENV: 'development' } as Env, 'http://world/ws?spawn=-1,5')).toBeUndefined();
    });

    it('ignores malformed, oversized and repeated frames, and keeps ticking', async () => {
        const c = await join();
        const s0 = await c.snapshotAt(0);
        const before = (await stats()).droppedMalformed;
        c.send('{"json": true}');
        c.send(new Uint8Array(1000).fill(MsgType.Input));
        c.send(new Uint8Array([99, 1, 2, 3]));
        c.send(new Uint8Array([MsgType.Input, 1, 2]));
        c.send(new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0, 0xff])); // reserved bits
        c.send(encodeHello('again'));
        c.send(new Uint8Array([]));
        await c.snapshotAt(s0.tick + 10);
        const st = await stats();
        expect(st.droppedMalformed - before).toBe(7);
        expect(st.players).toBe(1);
        expect(st.loopRunning).toBe(true);
    });

    it('closes a socket that sends anything but Hello first', async () => {
        const c = await TestClient.connect(url);
        clients.push(c);
        c.send(new Uint8Array([MsgType.Input, 1, 0, 0, 0, 1, 0, 0, 0, 0]));
        expect((await c.until(() => c.closed)).code).toBe(1008);
    });

    it('drops a burst over the rate budget but keeps the player', async () => {
        const c = await join();
        const s0 = await c.snapshotAt(0);
        const before = await stats();
        for (let i = 0; i < MSG_BURST + 40; i++) c.input(s0.tick + 2 + (i % 50), 0);
        await c.snapshotAt(s0.tick + 10);
        const st = await stats();
        expect(st.droppedRate - before.droppedRate).toBeGreaterThan(0);
        expect(st.players).toBe(1);
        expect(c.closed).toBeUndefined();
    });

    it('closes a flooding socket with 1008 and keeps serving a good player', { timeout: 20_000 }, async () => {
        const good = await join('good');
        const flood = await join('flood');
        const s0 = await good.snapshotAt(0);
        const kicked0 = (await stats()).kicked;
        for (let i = 0; i < 5000; i++) flood.input(s0.tick + 2 + (i % 50), 0);
        // Promptly: the server drops the flooder within 2 s (in practice by its ~180th frame).
        await until(async () => (await stats()).kicked > kicked0, 2000);
        expect((await stats()).players).toBe(1);
        expect(await closeCode(flood)).toBe(1008);
        const later = await good.snapshotAt(s0.tick + 30);
        expect(later.others).toEqual([]);
    });

    it('closes a socket that sends a truncated Hello', async () => {
        const c = await TestClient.connect(url);
        clients.push(c);
        c.send(new Uint8Array([MsgType.Hello]));
        expect((await c.until(() => c.closed)).code).toBe(1008);
    });

    it('closes a socket that never says Hello', { timeout: 20_000 }, async () => {
        const kicked0 = (await stats()).kicked;
        const c = await TestClient.connect(url);
        clients.push(c);
        const t0 = Date.now();
        // On time: by the deadline plus a second the server has dropped it and the
        // close frame has reached the client (CLOSING).
        for (;;) {
            const s = await stats();
            if (s.kicked > kicked0 && s.sockets === 0) break;
            expect(Date.now() - t0).toBeLessThan(TEST_HELLO_TIMEOUT_MS + 1000);
            await new Promise((r) => setTimeout(r, 50));
        }
        expect(Date.now() - t0).toBeGreaterThanOrEqual(TEST_HELLO_TIMEOUT_MS - 100);
        await c.until(() => c.ws.readyState >= 2, 500);
        expect(await closeCode(c)).toBe(1008);
    });

    it('frees the slot of a player who sends no input', async () => {
        const idle = await join('idle');
        const busy = await join('busy');
        const s0 = await busy.snapshotAt(0);
        let t = s0.tick + 3;
        const keepBusy = setInterval(() => busy.input(t++, 0), 1000 / 30);
        try {
            const closed = await idle.until(() => idle.closed, TEST_IDLE_TIMEOUT_MS + 3000);
            expect(closed.code).toBe(4001);
            expect(busy.closed).toBeUndefined();
            expect((await stats()).players).toBe(1);
        } finally {
            clearInterval(keepBusy);
        }
    });

    it('introduces every ship it shows (Enter before the snapshot that holds it)', async () => {
        // Spawns are random, so a pair may or may not start in view of each other; whichever
        // it is, the socket must never show a ship it hasn't introduced. interest.test.ts
        // places ships and checks the sequences.
        const a = await join('A');
        const b = await join('B');
        await a.snapshotAt((await a.snapshotAt(0)).tick + 10);
        await b.snapshotAt((await b.snapshotAt(0)).tick + 10);
        expect(a.strangers + b.strangers).toBe(0);
        for (const [c, other] of [[a, b], [b, a]] as const) {
            const seen = new Set(c.snapshots.flatMap((s) => s.others.map((o) => o.id)));
            expect([...seen].every((id) => id === other.welcome!.you)).toBe(true);
            expect([...c.known]).toEqual(seen.size ? [[other.welcome!.you, other === a ? 'A' : 'B']] : []);
        }
    });

    it('stops the loop when the last socket closes, and resumes on the same clock', async () => {
        const a = await join();
        const b = await join();
        const epoch = a.welcome!.epochMs;
        await a.close();
        await until(async () => (await stats()).players === 1);
        expect((await stats()).loopRunning).toBe(true);
        await b.close();
        await until(async () => !(await stats()).loopRunning);
        const stopped = await stats();
        await new Promise((r) => setTimeout(r, 300));
        const later = await stats();
        expect(later.ticksRun).toBe(stopped.ticksRun);
        expect(later.players).toBe(0);

        const c = await join();
        expect(c.welcome!.epochMs).toBe(epoch);
        expect(Math.abs(c.welcome!.tick - (Date.now() - epoch) / TICK_MS)).toBeLessThan(5);
        expect((await stats()).loopStarts).toBe(later.loopStarts + 1);
    });

    it('a socket that hibernated before saying hello can still join', async () => {
        const c = await TestClient.connect(url);
        clients.push(c);
        await server.getWorker<Env>().evictDurableObject('WORLD', { name: WORLD_NAME, webSockets: 'hibernate' });
        c.send(encodeHello('Sleepy'));
        await c.until(() => c.welcome);
        await c.snapshotAt(0);
    });
});
