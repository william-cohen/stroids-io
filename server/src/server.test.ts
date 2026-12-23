import { io, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GAME_SIZE, SNAPSHOT_RATE } from '@stroids/shared';
import type { ClientToServerEvents, GameState, ServerToClientEvents } from '@stroids/shared';
import { silentLogger } from './logger';
import { createGameServer, type GameServer } from './server';

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

let server: GameServer;
let clients: Client[];

beforeEach(async () => {
    server = createGameServer({ port: 0, host: '127.0.0.1', log: silentLogger });
    await server.listen();
    clients = [];
});

afterEach(async () => {
    for (const client of clients) client.disconnect();
    await server.close();
});

async function connect(): Promise<Client> {
    const client: Client = io(`http://127.0.0.1:${server.port}`, {
        transports: ['websocket'],
        forceNew: true,
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('connect_error', reject);
    });
    return client;
}

/** Same client with the types removed, for sending payloads the protocol forbids. */
const raw = (client: Client) => client as unknown as Socket;

const nextEvent = <E extends keyof ServerToClientEvents>(client: Client, event: E) =>
    new Promise<Parameters<ServerToClientEvents[E]>[0]>((resolve) => {
        raw(client).once(event as string, resolve as (payload: unknown) => void);
    });

const nextStates = (client: Client, count: number) =>
    new Promise<GameState[]>((resolve) => {
        const states: GameState[] = [];
        const onState = (state: GameState) => {
            states.push(state);
            if (states.length === count) {
                client.off('state', onState);
                resolve(states);
            }
        };
        client.on('state', onState);
    });

/** Resolves once the server has handled everything this client sent before (events are ordered). */
const fence = (client: Client) => new Promise<void>((resolve) => client.emit('latency', resolve));

async function join(client: Client, name: unknown): Promise<void> {
    const welcome = nextEvent(client, 'message');
    raw(client).emit('join', name);
    await welcome;
}

async function nameOf(client: Client, id: string) {
    const reply = nextEvent(client, 'nameIs');
    client.emit('nameOf', id);
    return reply;
}

const healthz = async () =>
    (await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json()) as { ok: boolean; players: number };

describe('http', () => {
    it('GET /healthz reports ok and the player count', async () => {
        expect(await healthz()).toEqual({ ok: true, players: 0 });
        await join(await connect(), 'a');
        expect(await healthz()).toEqual({ ok: true, players: 1 });
    });

    it('binds the requested port 0 to a real one', () => {
        expect(server.port).toBeGreaterThan(0);
    });
});

describe('join and state', () => {
    it('welcomes the player, then streams sane state at the snapshot rate', async () => {
        const client = await connect();
        const welcome = nextEvent(client, 'message');
        const states = nextStates(client, 5);
        client.emit('join', 'Ada');
        expect(await welcome).toBe('Welcome! Use the arrow keys to move.');

        const received = await states;
        const first = received[0]!;
        expect(first.player).toMatchObject({
            id: client.id,
            alive: true,
            thrust: false,
            vx: 0,
            vy: 0,
        });
        expect(first.player.x).toBeGreaterThanOrEqual(0);
        expect(first.player.x).toBeLessThan(GAME_SIZE);
        expect(first.player.y).toBeGreaterThanOrEqual(0);
        expect(first.player.y).toBeLessThan(GAME_SIZE);
        expect(first).toMatchObject({ score: 0, leader: client.id, enemies: [] });
        expect(first).not.toHaveProperty('asteroids');

        // Server timestamps: 4 intervals of ~1/6 s.
        const interval = (received[4]!.timestamp - first.timestamp) / 4;
        expect(interval).toBeGreaterThan(1000 / SNAPSHOT_RATE - 40);
        expect(interval).toBeLessThan(1000 / SNAPSHOT_RATE + 40);
    });

    it('sends nothing to a player who has not joined', async () => {
        const client = await connect();
        let states = 0;
        client.on('state', () => states++);
        await new Promise((resolve) => setTimeout(resolve, 450)); // ~2.5 snapshot periods
        expect(states).toBe(0);
    });

    it('a double join leaves exactly one player', async () => {
        const client = await connect();
        await join(client, 'first');
        await join(client, 'second');
        expect(await healthz()).toEqual({ ok: true, players: 1 });
        expect((await nameOf(client, client.id!)).username).toBe('second');
    });

    it('removes the player on disconnect', async () => {
        const a = await connect();
        const b = await connect();
        await join(a, 'a');
        await join(b, 'b');
        expect((await healthz()).players).toBe(2);
        a.disconnect();
        await expect.poll(async () => (await healthz()).players).toBe(1);
    });
});

describe('nameOf', () => {
    it('returns the name of a joined player', async () => {
        const a = await connect();
        const b = await connect();
        await join(a, '  Grace  ');
        await join(b, 'b');
        expect(await nameOf(b, a.id!)).toEqual({ id: a.id, username: 'Grace' });
    });

    it('stays silent for an unknown id', async () => {
        const client = await connect();
        await join(client, 'a');
        let replies = 0;
        client.on('nameIs', () => replies++);
        client.emit('nameOf', 'nobody');
        raw(client).emit('nameOf', null);
        raw(client).emit('nameOf', { id: 'x' });
        await fence(client);
        expect(replies).toBe(0);
    });
});

describe('time sync and latency', () => {
    it('ts_0 echoes t0 and adds a server time', async () => {
        const client = await connect();
        const before = Date.now();
        const reply = nextEvent(client, 'ts_1');
        client.emit('ts_0', { t0: 1234.5 });
        const { t0, t1 } = await reply;
        expect(t0).toBe(1234.5);
        expect(t1).toBeGreaterThanOrEqual(before);
        expect(t1).toBeLessThanOrEqual(Date.now());
    });

    it('calls the latency ack', async () => {
        await fence(await connect());
    });
});

describe('malformed payloads', () => {
    it('are ignored: the server stays up, keeps streaming and truncates names', async () => {
        const client = await connect();
        await join(client, 'Ada');
        const s = raw(client);

        for (const bad of [null, [true], 'x', {}, [1, 2, 3, 4], [true, true, true, true, true], undefined]) {
            s.emit('input', bad);
        }
        s.emit('input'); // no arguments at all
        for (const bad of [null, 'x', { t0: 'now' }, { t0: NaN }, {}, 5]) s.emit('ts_0', bad);
        s.emit('ts_0');
        for (const bad of [null, 5, {}]) s.emit('nameOf', bad);
        for (const bad of [null, 'nope', {}]) s.emit('latency', bad);
        s.emit('latency');
        s.emit('not_an_event', { evil: true });
        s.emit('input', [true, false, false, true]); // a valid one still works
        await fence(client);

        // Still alive and still streaming.
        const [state] = await nextStates(client, 1);
        expect(state!.player.id).toBe(client.id);

        // join with junk falls back to the default name; huge names are cut to 16.
        for (const [junk, expected] of [
            [{}, 'Anonymous'],
            [null, 'Anonymous'],
            ['   ', 'Anonymous'],
            ['x'.repeat(10_000), 'x'.repeat(16)],
        ] as const) {
            await join(client, junk);
            expect((await nameOf(client, client.id!)).username).toBe(expected);
        }
        expect(await healthz()).toEqual({ ok: true, players: 1 });
    });
});
