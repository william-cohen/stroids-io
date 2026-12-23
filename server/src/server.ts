import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Server } from 'socket.io';
import { DEFAULT_SERVER_PORT, TICKS_PER_SNAPSHOT, TICK_RATE } from '@stroids/shared';
import type { ClientToServerEvents, ServerToClientEvents } from '@stroids/shared';
import { Game } from './game';
import { startLoop } from './loop';
import { consoleLogger, type Logger } from './logger';
import { parseId, parseInput, parseTimeSync, sanitizeName } from './validate';

export interface GameServerOptions {
    /** 0 picks a free port (handy in tests). Default DEFAULT_SERVER_PORT. */
    port?: number;
    host?: string;
    /** Origins allowed to open a socket from a browser. */
    corsOrigin?: string[];
    /** Directory of a built client to serve at /. */
    staticDir?: string;
    log?: Logger;
}

export interface GameServer {
    /** Start listening and the game loop. Resolves with the bound port. */
    listen(): Promise<number>;
    /** Stop the loop, disconnect everyone, close the listener. Safe to call twice. */
    close(): Promise<void>;
    /** The bound port, or 0 before `listen()` resolves. */
    readonly port: number;
}

/** Server clock in ms; the same one stamps GameState and answers time-sync requests. */
export const serverTime = (): number => Date.now();

/** Keeps a bad packet or a bug in one handler from becoming an uncaught exception. */
function guard<A extends unknown[]>(log: Logger, event: string, handler: (...args: A) => void) {
    return (...args: A): void => {
        try {
            handler(...args);
        } catch (err) {
            log.error(`handler for "${event}" failed`, err);
        }
    };
}

export function createGameServer(options: GameServerOptions = {}): GameServer {
    const {
        port: requestedPort = DEFAULT_SERVER_PORT,
        host = '0.0.0.0',
        corsOrigin = [],
        staticDir,
        log = consoleLogger(),
    } = options;

    const game = new Game();

    const app = express();
    app.get('/healthz', (_req, res) => {
        res.json({ ok: true, players: game.playerCount });
    });
    if (staticDir) app.use(express.static(staticDir));

    const httpServer = createServer(app);
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
        cors: { origin: corsOrigin },
        // Every legitimate packet is tiny; don't buffer megabytes for a hostile one.
        maxHttpBufferSize: 64 * 1024,
    });

    io.on('connection', (socket) => {
        // Handlers take `unknown`: the types in the event map are what well-behaved clients send.
        const on = (event: keyof ClientToServerEvents, handler: (arg: unknown) => void) =>
            socket.on(event, guard(log, event, handler));

        // Players only exist after `join`; socket id is the player id.
        on('join', (rawName) => {
            const name = sanitizeName(rawName);
            game.join(socket.id, name); // replaces any player this socket already had
            socket.emit('message', 'Welcome! Use the arrow keys to move.');
            log.debug(`${socket.id} joined as "${name}"`);
        });

        on('input', (raw) => {
            const keys = parseInput(raw);
            if (keys) game.setInput(socket.id, keys);
            else log.debug(`${socket.id} sent malformed input`);
        });

        on('nameOf', (rawId) => {
            const id = parseId(rawId);
            const username = id === undefined ? undefined : game.nameOf(id);
            if (id !== undefined && username !== undefined) socket.emit('nameIs', { id, username });
        });

        on('ts_0', (raw) => {
            const request = parseTimeSync(raw);
            if (request) socket.emit('ts_1', { t0: request.t0, t1: serverTime() });
        });

        on('latency', (ack) => {
            if (typeof ack === 'function') ack();
        });

        socket.on('disconnect', () => game.leave(socket.id));
    });

    let tick = 0;
    const onTick = (dt: number) => {
        game.update(dt);
        if (++tick % TICKS_PER_SNAPSHOT !== 0) return;
        for (const [id, state] of game.snapshots(serverTime())) {
            io.sockets.sockets.get(id)?.emit('state', state);
        }
    };

    let stopLoop: (() => void) | undefined;
    let listening = false;

    return {
        get port() {
            return listening ? (httpServer.address() as AddressInfo).port : 0;
        },

        listen() {
            return new Promise<number>((resolve, reject) => {
                httpServer.once('error', reject);
                httpServer.listen(requestedPort, host, () => {
                    httpServer.off('error', reject);
                    listening = true;
                    stopLoop = startLoop(TICK_RATE, onTick, log);
                    resolve((httpServer.address() as AddressInfo).port);
                });
            });
        },

        async close() {
            stopLoop?.();
            stopLoop = undefined;
            if (!listening) return;
            listening = false;
            const closed = io.close(); // disconnects sockets and closes httpServer
            httpServer.closeAllConnections(); // don't wait on keep-alive HTTP connections
            await closed;
        },
    };
}
