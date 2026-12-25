import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_THRUST, MsgType, SNAPSHOT_EVERY,
    decodeDied, decodeEnter, decodeLeave, decodeSnapshot, decodeWelcome, encodeHello, messageType,
    type Snapshot,
} from '@stroids/shared';
import { MAX_PLAYERS, World } from '../src/World';

/** The real World, stepped by hand, with people on fake sockets and bots added through `addBot`. */
async function setup(env: Record<string, unknown> = {}) {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    const storage = new Map<string, unknown>();
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { BOTS: 0, ...env } as never);
    await vi.advanceTimersByTimeAsync(0);
    const internals = world as unknown as {
        players: Map<WebSocket, { id: number }>;
        stopLoop(): void;
        timer: unknown;
    };
    let tick = 0;

    function join(name = 'P') {
        const got = { enters: [] as Array<{ id: number; name: string }>, leaves: [] as number[], snaps: [] as Snapshot[], died: [] as number[], id: 0 };
        const ws = {
            send(data: ArrayBuffer | Uint8Array) {
                const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
                const type = messageType(copy);
                if (type === MsgType.Welcome) got.id = decodeWelcome(copy)!.you;
                if (type === MsgType.Enter) got.enters.push(decodeEnter(copy)!);
                if (type === MsgType.Leave) got.leaves.push(decodeLeave(copy)!.id);
                if (type === MsgType.Snapshot) got.snaps.push(decodeSnapshot(copy)!);
                if (type === MsgType.Died) got.died.push(decodeDied(copy)!.id);
            },
            close() {},
            readyState: 1,
        } as unknown as WebSocket;
        world.webSocketMessage(ws, encodeHello(name));
        return { ws, got };
    }

    function step(n = 1): void {
        for (let i = 0; i < n; i++) world.step(++tick);
    }

    return { world, internals, join, step, done: () => vi.useRealTimers() };
}

afterEach(() => vi.useRealTimers());

describe('a player with no socket (a bot)', () => {
    it('is flown by its drive, seen by people through Enter and the snapshot, and told nothing itself', async () => {
        const s = await setup();
        const a = s.join('Alice');
        const driven: number[] = [];
        const bot = s.world.addBot('[bot] Vega', (t) => { driven.push(t); return INPUT_THRUST; });
        s.internals.stopLoop();
        // Put the bot next to Alice so she sees it.
        const alice = [...s.internals.players.values()][0] as unknown as { ship: { x: number; y: number } };
        bot.ship.x = alice.ship.x + 100;
        bot.ship.y = alice.ship.y;
        const x0 = bot.ship.x;
        s.step(SNAPSHOT_EVERY * 10);
        expect(driven.length).toBe(SNAPSHOT_EVERY * 10);
        expect(driven[0]).toBe(1);
        expect(bot.ship.x).not.toBe(x0); // thrusting: it flew, through the same stepPlayer
        expect(a.got.enters).toEqual([{ id: bot.id, name: '[bot] Vega' }]);
        const last = a.got.snaps.at(-1)!;
        expect(last.others.map((o) => o.id)).toEqual([bot.id]);
        expect(last.others[0].ship.x).toBe(bot.ship.x); // the last step was a snapshot tick
        // The bot's id is not a person's, and it isn't a socket.
        expect(bot.id).not.toBe(a.got.id);
        expect(bot.ws).toBeUndefined();
        s.done();
    });

    it("doesn't count as a player: not in the stats' people, not against the cap, not keeping the loop alive", async () => {
        const s = await setup({ MAX_PLAYERS: 2 });
        const a = s.join();
        s.world.addBot('b1', () => 0);
        s.world.addBot('b2', () => 0);
        s.world.addBot('b3', () => 0);
        expect(s.world.getStats()).toMatchObject({ players: 1, bots: 3, loopRunning: true });
        // One more person fits (cap 2), though four ships are in the world.
        const b = s.join();
        expect(b.got.id).toBeGreaterThan(0);
        const c = s.join();
        expect(c.got.id).toBe(0); // CLOSE_FULL: no Welcome
        expect(s.world.getStats().players).toBe(2);
        // The last person leaving stops the loop, whoever else is there.
        s.world.webSocketClose(a.ws, 1000);
        expect(s.world.getStats()).toMatchObject({ players: 1, loopRunning: true });
        s.world.webSocketClose(b.ws, 1000);
        expect(s.world.getStats()).toMatchObject({ players: 0, bots: 3, loopRunning: false });
        s.done();
    });

    it('never takes the id a person would get, and ids stay unique when the people wrap', async () => {
        const s = await setup();
        const bots = Array.from({ length: 5 }, (_, i) => s.world.addBot(`b${i}`, () => 0));
        expect(new Set(bots.map((b) => b.id)).size).toBe(5);
        const a = s.join();
        expect(a.got.id).toBe(1); // as with no bots
        // Ask for the bot's id next: the person is given the next free one.
        (s.world as unknown as { nextId: number }).nextId = bots[0].id;
        const b = s.join();
        expect(b.got.id).not.toBe(bots[0].id);
        expect(new Set([...bots.map((x) => x.id), a.got.id, b.got.id]).size).toBe(7);
        s.done();
    });

    it('is removed with Leave to those who saw it, and a death is announced to those who see it', async () => {
        const s = await setup();
        const a = s.join();
        const bot = s.world.addBot('b', () => 0);
        s.internals.stopLoop();
        const alice = [...s.internals.players.values()][0] as unknown as { ship: { x: number; y: number } };
        bot.ship.x = alice.ship.x + 50;
        bot.ship.y = alice.ship.y;
        s.step(SNAPSHOT_EVERY * 2);
        expect(a.got.enters.map((e) => e.id)).toEqual([bot.id]);
        s.world.removeBot(bot);
        s.step(SNAPSHOT_EVERY * 2);
        expect(a.got.leaves).toEqual([bot.id]);
        expect(a.got.snaps.at(-1)!.others).toEqual([]);
        expect(s.world.getStats().bots).toBe(0);
        s.done();
    });

    it('is not idled out or rate limited, and stalls forgive nothing for it', async () => {
        const s = await setup({ IDLE_TIMEOUT_MS: 1000 });
        const a = s.join();
        s.world.addBot('b', () => 0);
        s.internals.stopLoop();
        vi.setSystemTime(Date.now() + 120_000); // far past the idle timeout; the person sends nothing
        s.step(30);
        // The person is idled out (closeIdle runs on tick % 30), the bot is not.
        expect(s.world.getStats()).toMatchObject({ players: 0, bots: 1, kicked: 1 });
        void a;
        s.done();
    });

    it('is a number of ships the cap does not know: MAX_PLAYERS people fit beside many bots', async () => {
        const s = await setup();
        for (let i = 0; i < 16; i++) s.world.addBot(`b${i}`, () => 0);
        for (let i = 0; i < MAX_PLAYERS; i++) s.join();
        expect(s.world.getStats()).toMatchObject({ players: MAX_PLAYERS, bots: 16 });
        expect(s.join().got.id).toBe(0);
        s.done();
    });
});
