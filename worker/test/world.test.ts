import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { TestHarness } from 'wrangler';
import {
    INPUT_RIGHT, INPUT_THRUST, MsgType, NO_INPUT_LEAD, TICK_MS,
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
        const before = Date.now();
        const c = await join('Ada');
        const after = Date.now();
        const w = c.welcome!;
        expect(w.you).toBeGreaterThan(0);
        // The server read its clock while handling our Hello, between our two readings of ours.
        expect(w.tick).toBeGreaterThanOrEqual((before - w.epochMs) / TICK_MS - 1);
        expect(w.tick).toBeLessThanOrEqual((after - w.epochMs) / TICK_MS + 1);
        const first = await c.snapshotAt(0);
        const later = await c.snapshotAt(first.tick + 10);
        // A snapshot every 2nd tick, in order. A server that stalled skips ticks to catch up,
        // so how many ticks apart two snapshots are is not fixed.
        expect(later.tick).toBeGreaterThanOrEqual(first.tick + 10);
        expect(c.snapshots.every((s, i) => s.tick % 2 === 0 && (i === 0 || s.tick > c.snapshots[i - 1].tick))).toBe(true);
        expect(first.inputLead).toBe(NO_INPUT_LEAD);
        expect(first.others).toEqual([]);
        expect((await stats()).loopRunning).toBe(true);
    });

    it('applies the inputs it is sent, and acks them', async () => {
        const c = await join();
        const start = await c.snapshotAt(0);
        const before = await stats();
        // 41 inputs, each for its own tick and 10 to 50 ticks (the server takes up to 60) ahead of the
        // server's, so a pause of a third of a second before sending does not make any too late.
        // A server that stalls skips the ticks it cannot run, and an input stamped for one is lost
        // with it, so whether a given input lands is up to the server's speed. Some do, the ship
        // turns (a tick with no input repeats the last, so one landing is enough), and the server
        // acks. Which tick each input applies at exactly is checked in inputs.test.ts, in virtual time.
        let seq = 0;
        for (let t = before.tick + 10; t <= before.tick + 50; t++) seq = c.input(t, INPUT_RIGHT);
        const end = await c.snapshotAt(before.tick + 52);
        expect((await stats()).applied).toBeGreaterThan(before.applied);
        expect(end.ackSeq).toBeGreaterThan(0);
        expect(end.ackSeq).toBeLessThanOrEqual(seq);
        expect(end.you.angle).not.toBe(start.you.angle);
    });

    it('does not apply an input stamped for a tick already stepped', async () => {
        const c = await join();
        const s0 = await c.snapshotAt(0);
        const before = await stats();
        expect(before.tick).toBeGreaterThan(1);
        // The server's tick only moves forward, so a tick it had stepped when it answered
        // `stats` is late however long the frame takes to arrive, and is never applied.
        // Whether it is counted (droppedLate) or let go free because a stall made it late
        // depends on the server's speed, so this checks only what holds either way. The counter
        // and the lead the next snapshot reports are checked in inputs.test.ts, in virtual time.
        c.input(before.tick - 1, INPUT_THRUST);
        const later = await c.snapshotAt(before.tick + 30);
        expect(later.you).toEqual(replay(c, s0, later.tick, new Map()));
        expect(later.you.thrusting).toBe(false);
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

    it('keeps the player after a burst over the rate budget', async () => {
        const c = await join();
        await c.snapshotAt(0);
        const before = await stats();
        // Stamped ahead of the server's tick, so a stall cannot make them late.
        for (let i = 0; i < MSG_BURST + 40; i++) c.input(before.tick + 10 + (i % 40), 0);
        // How many of these the server drops is not fixed here: after a stall it refills every
        // bucket, since what queued behind the stall is not a flood, and then the whole burst fits.
        // The exact count and the refill are checked in inputs.test.ts, in virtual time, and that a
        // sustained flood is dropped and closed by the flood test below. What holds either way is
        // that 40 over the budget is not a flood: the server still serves this player.
        const after = await c.snapshotAt(before.tick + 10);
        expect(after.tick).toBeGreaterThanOrEqual(before.tick + 10);
        const st = await stats();
        expect(st.players).toBe(1);
        expect(st.kicked).toBe(before.kicked);
        expect(c.closed).toBeUndefined();
    });

    it('closes a flooding socket with 1008 and keeps serving a good player', { timeout: 20_000 }, async () => {
        const good = await join('good');
        const flood = await join('flood');
        await good.snapshotAt(0);
        // The good player is idle too, as far as the server can tell, and must not be dropped for it
        // however long the flood takes to be dealt with: an input for a tick ahead is a sign of life.
        const alive = setInterval(() => good.input(good.snapshots.at(-1)!.tick + 30, 0), 200);
        try {
            const start = await stats();
            const kicked0 = start.kicked;
            for (let i = 0; i < 5000; i++) flood.input(start.tick + 10 + (i % 40), 0);
            // How soon is a matter of the server's speed, so this waits for it. That it is by the
            // flooder's ~180th frame, within 2 s of a flood at 200 messages a second, is checked
            // under virtual time in netsim.test.ts.
            await until(async () => (await stats()).kicked > kicked0, 10_000);
            const st = await stats();
            expect(st.players).toBe(1);
            // The flooder left the world the moment it was kicked, so a snapshot from any later tick shows nobody.
            const later = await good.snapshotAt(st.tick + 2);
            expect(later.others).toEqual([]);
            expect(await closeCode(flood)).toBe(1008);
            expect(good.closed).toBeUndefined();
        } finally {
            clearInterval(alive);
        }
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

        const before = Date.now();
        const c = await join();
        const after = Date.now();
        expect(c.welcome!.epochMs).toBe(epoch);
        expect(c.welcome!.tick).toBeGreaterThanOrEqual((before - epoch) / TICK_MS - 1);
        expect(c.welcome!.tick).toBeLessThanOrEqual((after - epoch) / TICK_MS + 1);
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
