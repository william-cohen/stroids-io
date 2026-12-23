import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { TestHarness } from 'wrangler';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType, NO_INPUT_LEAD, TICK_MS,
    copyShip, createShip, encodeHello, stepShip, type Snapshot,
} from '@stroids/shared';
import type { Env, WorldStats } from '../src/World';
import { startWorld } from './harness';
import { TestClient } from './client';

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
    const res = await env.WORLD.get(env.WORLD.idFromName('world')).fetch('http://world/__stats');
    return res.json();
}

async function until(check: () => Promise<boolean>, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 20));
    }
}

/** Replay the server's rule locally: each tick applies its own input, or repeats the last. */
function replay(from: Snapshot, to: number, inputs: Map<number, number>, lastBits = 0) {
    const s = copyShip(from.you, createShip(0, 0));
    for (let t = from.tick + 1; t <= to; t++) {
        lastBits = inputs.get(t) ?? lastBits;
        stepShip(s, lastBits);
    }
    return s;
}

describe('the Worker', () => {
    it('answers 426 to a plain GET /ws and 404 elsewhere', async () => {
        expect((await server.fetch('/ws')).status).toBe(426);
        expect((await server.fetch('/nope')).status).toBe(404);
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
        expect(end.you).toEqual(replay(start, end.tick, inputs));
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
        expect(s2.you).toEqual(replay(s1, s2.tick, new Map(), INPUT_RIGHT));
        expect(s2.you.thrusting).toBe(false);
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

    it('caps the message rate per socket', async () => {
        const c = await join();
        const s0 = await c.snapshotAt(0);
        for (let i = 0; i < 400; i++) c.input(s0.tick + 2 + (i % 50), 0);
        await c.snapshotAt(s0.tick + 10);
        const st = await stats();
        expect(st.droppedRate).toBeGreaterThan(200);
        expect(st.players).toBe(1);
    });

    it('sends each player the other ships', async () => {
        const a = await join('A');
        const b = await join('B');
        const sa = await a.until(() => a.snapshots.find((s) => s.others.length === 1));
        const sb = await b.until(() => b.snapshots.find((s) => s.others.length === 1));
        expect(sa.others[0].id).toBe(b.welcome!.you);
        expect(sb.others[0].id).toBe(a.welcome!.you);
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
        await server.getWorker<Env>().evictDurableObject('WORLD', { name: 'world', webSockets: 'hibernate' });
        c.send(encodeHello('Sleepy'));
        await c.until(() => c.welcome);
        await c.snapshotAt(0);
    });
});
