/**
 * What the World does with the inputs it is sent, checked exactly: the real World with a
 * fake DO context under vitest's fake timers (as netsim.test.ts does), so the clock moves
 * only when the test moves it and nothing here depends on how fast a machine is.
 *
 * These checks used to live in world.test.ts, against workerd and real time. They sent an
 * input stamped a few ticks ahead of a snapshot's tick (133 ms of slack) and compared the
 * ship with a replay; any pause longer than that between receiving the snapshot and sending
 * the input (a busy CI runner) made the server drop it as late and the replay disagree.
 * world.test.ts keeps a version that needs no particular timing, for the real sockets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType, NO_INPUT_LEAD, TICK_MS,
    copyShip, createShip, decodeSnapshot, decodeWelcome, encodeHello, encodeInput, makeField, makeNearIndex, messageType, stepPlayer, type Snapshot, type Welcome,
} from '@stroids/shared';
import { FLOOD_STRIKES, MSG_BURST, MSG_RATE } from '../src/World';
import { startSim } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

/** One player who has said Hello, with 200 ms of ticks run so snapshots are flowing. */
async function joined() {
    // An empty sky: the replay below has no collisions, so a ship that hit a rock would not match it.
    const sim = await startSim({ asteroids: 0 });
    const sock = sim.rawSocket();
    sock.send(encodeHello('exact'));
    await sim.run(200);
    const snapshots = (): Snapshot[] =>
        sock.received.filter((m) => messageType(m) === MsgType.Snapshot).map((m) => decodeSnapshot(m)!);
    const welcome = decodeWelcome(sock.received.find((m) => messageType(m) === MsgType.Welcome)!)!;
    return { sim, sock, snapshots, welcome };
}

/** The server's rule, replayed: each tick applies its own input, or repeats the last. */
function replay(welcome: Welcome, from: Snapshot, to: number, inputs: Map<number, number>, lastBits = 0) {
    const s = copyShip(from.you, createShip(0, 0));
    const index = makeNearIndex(makeField(welcome.seed, 0));
    for (let t = from.tick + 1; t <= to; t++) {
        lastBits = inputs.get(t) ?? lastBits;
        stepPlayer(s, lastBits, t, index, welcome.you);
    }
    return s;
}

describe('inputs, in virtual time', () => {
    it('applies each input at exactly the tick it is stamped with', async () => {
        const { sim, sock, snapshots, welcome } = await joined();
        const start = snapshots().at(-1)!;
        const now = sim.stats().tick;
        const inputs = new Map<number, number>();
        let seq = 0;
        for (let t = now + 3; t <= now + 30; t++) {
            const bits = t < now + 11 ? INPUT_THRUST | INPUT_RIGHT : t < now + 19 ? INPUT_LEFT : INPUT_THRUST;
            inputs.set(t, bits);
            sock.send(encodeInput(++seq, t, bits));
        }
        await sim.run(TICK_MS * 45);
        const end = snapshots().find((s) => s.tick >= now + 40)!;
        // Ticks 31 to 40 have no input of their own: the last one (thrust) repeats.
        expect(end.you).toEqual(replay(welcome, start, end.tick, inputs));
        expect(end.ackSeq).toBe(seq);
        expect(sim.stats().droppedLate).toBe(0);
        expect(sim.stats().applied).toBe(28);
        const leads = snapshots().filter((s) => s.tick > start.tick && s.inputLead !== NO_INPUT_LEAD).map((s) => s.inputLead);
        expect(leads).toEqual([3]);
    });

    it('drops an input that arrives after its tick, repeats the last one and reports the lateness', async () => {
        const { sim, sock, snapshots, welcome } = await joined();
        const now = sim.stats().tick;
        sock.send(encodeInput(1, now + 3, INPUT_RIGHT));
        await sim.run(TICK_MS * 6);
        const s1 = snapshots().at(-1)!;
        expect(s1.tick).toBeGreaterThan(now + 3);
        expect(sim.stats().droppedLate).toBe(0);

        sock.send(encodeInput(2, s1.tick - 1, INPUT_THRUST)); // already stepped
        expect(sim.stats().droppedLate).toBe(1);
        await sim.run(TICK_MS * 4);
        const s2 = snapshots().find((s) => s.tick > s1.tick && s.inputLead !== NO_INPUT_LEAD)!;
        expect(s2.inputLead).toBeLessThanOrEqual(0);
        // The thrust never happened: the ship kept turning right.
        expect(s2.you).toEqual(replay(welcome, s1, s2.tick, new Map(), INPUT_RIGHT));
        expect(s2.you.thrusting).toBe(false);
    });
});

describe('the message budget, in virtual time', () => {
    it('drops exactly the messages over the burst, then lets through what the rate refills', async () => {
        const { sim, sock } = await joined();
        const lead = sim.stats().tick + 10;
        let seq = 0;
        const send = () => sock.send(encodeInput(++seq, lead + (seq % 40), 0));

        // No time passes between these, so the bucket does not refill: 120 fit, 40 do not.
        for (let i = 0; i < MSG_BURST + 40; i++) send();
        expect(sim.stats().droppedRate).toBe(40);
        expect(FLOOD_STRIKES).toBeGreaterThan(40);
        expect(sim.stats().players).toBe(1);
        expect(sock.closed).toBeUndefined();

        // A second later the bucket holds MSG_RATE tokens: that many fit, the next does not.
        await sim.run(1000);
        for (let i = 0; i < MSG_RATE; i++) send();
        expect(sim.stats().droppedRate).toBe(40);
        send();
        expect(sim.stats().droppedRate).toBe(41);
        expect(sim.stats().players).toBe(1);
        expect(sock.closed).toBeUndefined();
    });
});
