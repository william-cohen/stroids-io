import {
    GAME_SIZE,
    MAX_CLIENT_MESSAGE_BYTES,
    MsgType,
    NO_INPUT_LEAD,
    SNAPSHOT_EVERY,
    TICK_MS,
    TICK_RATE,
    createShip,
    decodeHello,
    decodeInput,
    encodeSnapshot,
    encodeWelcome,
    messageType,
    snapshotBytes,
    stepShip,
    type InputBits,
    type OtherShip,
    type ShipState,
} from '@stroids/shared';
import { sanitizeName } from './validate';

export interface Env {
    WORLD: DurableObjectNamespace;
    /** Close a socket that hasn't said Hello within this long (ms). From wrangler.jsonc vars; tests shorten it. */
    HELLO_TIMEOUT_MS?: string | number;
    /** Close a player who has sent no input for this long (ms). */
    IDLE_TIMEOUT_MS?: string | number;
    /** "production" (the wrangler.jsonc default) turns dev-only features off and the per-IP cap on. */
    ENV?: string;
    /** Sockets open at once from one client IP, in production. 0 turns the cap off. */
    MAX_CONNECTIONS_PER_IP?: string | number;
}

export const DEFAULT_MAX_CONNECTIONS_PER_IP = 8;

/** An input may be stamped at most this many ticks ahead (2 s); further ahead it is dropped. */
export const MAX_INPUT_LEAD = 60;
/** After a stall the loop runs at most this many ticks at once, then skips ahead. */
export const MAX_CATCH_UP = 5;
export const MAX_PLAYERS = 64;
/** Per-socket message budget: inputs come at 30/s, so this leaves room for jitter bursts. */
export const MSG_RATE = 60;
export const MSG_BURST = 120;
/**
 * This many over-budget messages within FLOOD_WINDOW_MS and the socket is closed as a flood.
 * A real client sends 30/s and never goes over; 60 drops in a second means sending at
 * least twice the budget. (Not "in a row": the bucket refills a token every 16 ms, so a
 * flooder on a slow host gets one through often enough to reset any run.)
 */
export const FLOOD_STRIKES = 60;
export const FLOOD_WINDOW_MS = 1000;
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** Alarms can fire a little early; a deadline this close counts as passed. */
const ALARM_SLACK_MS = 50;
/** Close codes: policy (flood, no or bad Hello), world full, idle. */
export const CLOSE_POLICY = 1008;
export const CLOSE_FULL = 1013;
export const CLOSE_IDLE = 4001;

/** Input ring: big enough for MAX_INPUT_LEAD, a power of two so a tick masks into it. */
const RING = 64;
const RING_MASK = RING - 1;

interface InputSlot { tick: number; seq: number; bits: InputBits }

interface Player {
    id: number;
    name: string;
    ws: WebSocket;
    ship: ShipState;
    inputs: InputSlot[];
    lastSeq: number;
    lastBits: InputBits;
    /** Seq of the last input applied by a step. (u32: wraps after 4.5 years at 30 Hz, so never in practice.) */
    ackSeq: number;
    /** When the last valid input arrived, for the idle timeout. */
    lastInputAt: number;
    /** Over-budget messages since strikesAt. */
    strikes: number;
    strikesAt: number;
    /** Smallest lead of the inputs received since the last snapshot. */
    minLead: number;
    tokens: number;
    tokensAt: number;
}

/** Counters for tests and the debug overlay; not part of the game. */
export interface WorldStats {
    players: number;
    sockets: number;
    loopRunning: boolean;
    loopStarts: number;
    tick: number;
    ticksRun: number;
    applied: number;
    droppedLate: number;
    droppedEarly: number;
    droppedMalformed: number;
    droppedRate: number;
    kicked: number;
}

interface Attachment { acceptedAt: number; ip?: string }

/**
 * The World Durable Object: the authority for one world (for now, the only one).
 *
 * Time is a tick count from the world's epoch, kept in storage, so the world clock is
 * the same before and after the object sleeps: asteroids (a pure function of the tick)
 * wake up where they should be. The tick loop runs only while at least one player is
 * connected. Sockets are hibernatable (ctx.acceptWebSocket), but the loop's timer keeps
 * the object awake while it runs; once the last player leaves the timer is cleared and
 * the object can hibernate or be evicted, costing nothing. Only sockets that haven't
 * said Hello yet can hibernate; ships live in memory, and if the object is ever evicted
 * mid-game its player sockets drop and the clients reconnect.
 *
 * Each step applies, for every player, the input stamped with exactly that tick, or
 * repeats the player's last input if it hasn't arrived. Inputs that arrive for a tick
 * already stepped are dropped: the client runs ahead of the server (ServerClock) so
 * this is rare, and each snapshot reports how early inputs are arriving.
 */
export class World {
    private epochMs = 0;
    private seed = 0;
    /** The last tick stepped. */
    private tick = 0;
    private readonly players = new Map<WebSocket, Player>();
    private nextId = 1;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly others: OtherShip[] = [];
    private snapshotBuf = new ArrayBuffer(snapshotBytes(MAX_PLAYERS));
    private readonly stats: Omit<WorldStats, 'players' | 'sockets' | 'loopRunning' | 'tick'> = {
        loopStarts: 0, ticksRun: 0, applied: 0, droppedLate: 0, droppedEarly: 0, droppedMalformed: 0, droppedRate: 0, kicked: 0,
    };
    private readonly helloTimeoutMs: number;
    private readonly idleTimeoutMs: number;
    private readonly production: boolean;
    /** Most sockets one IP may hold open (0: no cap). Only in production, where CF-Connecting-IP is Cloudflare's own. */
    private readonly maxPerIp: number;
    /** When the pending Hello alarm fires (0 if none is set), so accepts don't push it later. */
    private alarmAt = 0;

    constructor(
        private readonly ctx: DurableObjectState,
        env: Env,
        private readonly now: () => number = Date.now,
    ) {
        this.helloTimeoutMs = Number(env.HELLO_TIMEOUT_MS ?? DEFAULT_HELLO_TIMEOUT_MS);
        this.idleTimeoutMs = Number(env.IDLE_TIMEOUT_MS ?? DEFAULT_IDLE_TIMEOUT_MS);
        this.production = env.ENV === 'production';
        this.maxPerIp = this.production ? Number(env.MAX_CONNECTIONS_PER_IP ?? DEFAULT_MAX_CONNECTIONS_PER_IP) : 0;
        void ctx.blockConcurrencyWhile(async () => {
            let epochMs = await ctx.storage.get<number>('epochMs');
            let seed = await ctx.storage.get<number>('seed');
            if (epochMs === undefined || seed === undefined) {
                epochMs = this.now();
                seed = crypto.getRandomValues(new Uint32Array(1))[0];
                await ctx.storage.put({ epochMs, seed });
            }
            this.epochMs = epochMs;
            this.seed = seed;
            this.tick = this.tickAt(this.now());
        });
    }

    async fetch(request: Request): Promise<Response> {
        if (!this.production && new URL(request.url).pathname === '/__stats') return Response.json(this.getStats());
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response('Expected a WebSocket upgrade', { status: 426 });
        }
        const ip = request.headers.get('CF-Connecting-IP') ?? undefined;
        if (ip && this.maxPerIp > 0 && this.socketsFrom(ip) >= this.maxPerIp) {
            return new Response('Too many connections from your address', { status: 429 });
        }
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server);
        const attachment: Attachment = { acceptedAt: this.now(), ip };
        server.serializeAttachment(attachment);
        // The deadline is an alarm, not a timer: a socket waiting for Hello can still hibernate.
        // An object woken from hibernation forgets alarmAt, so ask storage before setting one.
        if (!this.alarmAt) this.alarmAt = (await this.ctx.storage.getAlarm()) ?? 0;
        if (!this.alarmAt) {
            this.alarmAt = attachment.acceptedAt + this.helloTimeoutMs;
            await this.ctx.storage.setAlarm(this.alarmAt);
        }
        return new Response(null, { status: 101, webSocket: client });
    }

    /** Sockets open from `ip`, said Hello or not. Read from each socket's attachment, so it survives hibernation. */
    private socketsFrom(ip: string): number {
        let n = 0;
        for (const ws of this.ctx.getWebSockets()) {
            if ((ws.deserializeAttachment() as Attachment | null)?.ip === ip) n++;
        }
        return n;
    }

    /** Close sockets that never said Hello; come back for any still within their deadline. */
    async alarm(): Promise<void> {
        this.alarmAt = 0;
        const now = this.now();
        let next = Infinity;
        for (const ws of this.ctx.getWebSockets()) {
            if (this.players.has(ws)) continue;
            const { acceptedAt } = (ws.deserializeAttachment() ?? { acceptedAt: 0 }) as Attachment;
            const deadline = acceptedAt + this.helloTimeoutMs;
            if (deadline <= now + ALARM_SLACK_MS) this.kick(ws, CLOSE_POLICY, 'no hello');
            else next = Math.min(next, deadline);
        }
        if (next !== Infinity) {
            this.alarmAt = next;
            await this.ctx.storage.setAlarm(next);
        }
    }

    webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): void {
        // Frames still queued from a socket we closed (a flood) cost nothing more.
        if (ws.readyState !== WebSocket.OPEN) return;
        const player = this.players.get(ws);
        if (player && !this.spendToken(player)) {
            this.stats.droppedRate++;
            const now = this.now();
            if (now - player.strikesAt > FLOOD_WINDOW_MS) {
                player.strikesAt = now;
                player.strikes = 0;
            }
            if (++player.strikes >= FLOOD_STRIKES) this.kick(ws, CLOSE_POLICY, 'flood');
            return;
        }
        // Before Hello the budget is one message: it must be a valid Hello, or the socket closes.
        if (!player && (typeof message === 'string' || messageType(message) !== MsgType.Hello || !decodeHello(message))) {
            this.stats.droppedMalformed++;
            this.kick(ws, CLOSE_POLICY, 'hello first');
            return;
        }
        if (typeof message === 'string' || message.byteLength > MAX_CLIENT_MESSAGE_BYTES) {
            this.stats.droppedMalformed++;
            return;
        }
        switch (messageType(message)) {
            case MsgType.Hello: return this.onHello(ws, message);
            case MsgType.Input: return this.onInput(player, message);
            default: this.stats.droppedMalformed++;
        }
    }

    webSocketClose(ws: WebSocket, code: number): void {
        this.leave(ws);
        try {
            ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
        } catch {
            // Already closed.
        }
    }

    webSocketError(ws: WebSocket): void {
        this.leave(ws);
    }

    getStats(): WorldStats {
        return {
            ...this.stats,
            players: this.players.size,
            sockets: this.ctx.getWebSockets().length,
            loopRunning: this.timer !== undefined,
            kicked: this.stats.kicked,
            tick: this.tick,
        };
    }

    // --- players ---

    private onHello(ws: WebSocket, message: ArrayBuffer): void {
        const hello = decodeHello(message);
        if (!hello || this.players.has(ws)) {
            this.stats.droppedMalformed++;
            return;
        }
        if (this.players.size >= MAX_PLAYERS) {
            this.kick(ws, CLOSE_FULL, 'world full');
            return;
        }
        if (!this.timer) this.startLoop();
        const id = this.nextId;
        this.nextId = (this.nextId % 0xffff) + 1;
        const ship = createShip(
            GAME_SIZE * (0.4 + 0.2 * Math.random()),
            GAME_SIZE * (0.4 + 0.2 * Math.random()),
            Math.floor(Math.random() * 4096),
        );
        const player: Player = {
            id, name: sanitizeName(hello.name), ws, ship,
            inputs: Array.from({ length: RING }, () => ({ tick: -1, seq: 0, bits: 0 })),
            lastSeq: 0, lastBits: 0, ackSeq: 0, minLead: NO_INPUT_LEAD, lastInputAt: this.now(), strikes: 0, strikesAt: 0,
            tokens: MSG_BURST, tokensAt: this.now(),
        };
        this.players.set(ws, player);
        ws.send(encodeWelcome({ you: id, tick: this.tick, epochMs: this.epochMs, seed: this.seed }));
    }

    private onInput(player: Player | undefined, message: ArrayBuffer): void {
        const input = decodeInput(message);
        if (!player || !input || input.seq <= player.lastSeq) {
            this.stats.droppedMalformed++;
            return;
        }
        player.lastSeq = input.seq;
        player.lastInputAt = this.now();
        const lead = input.tick - this.tick;
        player.minLead = Math.min(player.minLead, lead);
        if (lead <= 0) {
            this.stats.droppedLate++;
            return;
        }
        if (lead > MAX_INPUT_LEAD) {
            this.stats.droppedEarly++;
            return;
        }
        const slot = player.inputs[input.tick & RING_MASK];
        slot.tick = input.tick;
        slot.seq = input.seq;
        slot.bits = input.bits;
    }

    /** Close a socket from our side, dropping its player now rather than when the close completes. */
    private kick(ws: WebSocket, code: number, reason: string): void {
        this.stats.kicked++;
        this.leave(ws);
        try {
            ws.close(code, reason);
        } catch {
            // Already closing.
        }
    }

    private leave(ws: WebSocket): void {
        this.players.delete(ws);
        if (this.players.size === 0) this.stopLoop();
    }

    private spendToken(p: Player): boolean {
        const t = this.now();
        p.tokens = Math.min(MSG_BURST, p.tokens + ((t - p.tokensAt) * MSG_RATE) / 1000);
        p.tokensAt = t;
        if (p.tokens < 1) return false;
        p.tokens -= 1;
        return true;
    }

    // --- the loop ---

    private tickAt(ms: number): number {
        return Math.floor((ms - this.epochMs) / TICK_MS);
    }

    private startLoop(): void {
        this.stats.loopStarts++;
        // An empty world doesn't step; it resumes at whatever tick the clock says now.
        this.tick = this.tickAt(this.now());
        this.schedule();
    }

    private stopLoop(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
    }

    private schedule(): void {
        const due = this.epochMs + (this.tick + 1) * TICK_MS;
        this.timer = setTimeout(this.wake, Math.max(1, due - this.now()));
    }

    private readonly wake = (): void => {
        const target = this.tickAt(this.now());
        if (target - this.tick > MAX_CATCH_UP) this.tick = target - MAX_CATCH_UP;
        while (this.tick < target) {
            // The tick advances even if its step throws, so one bad tick can't wedge the loop.
            const t = ++this.tick;
            try {
                this.step(t);
            } catch (err) {
                console.error('tick failed', err);
            }
        }
        if (this.timer !== undefined) this.schedule();
    };

    /** Step the world through tick `t`. Public for tests and the benchmark. */
    step(t: number): void {
        this.stats.ticksRun++;
        for (const p of this.players.values()) {
            const slot = p.inputs[t & RING_MASK];
            if (slot.tick === t) {
                p.lastBits = slot.bits;
                p.ackSeq = slot.seq;
                this.stats.applied++;
            }
            stepShip(p.ship, p.lastBits);
        }
        if (t % SNAPSHOT_EVERY === 0) this.sendSnapshots(t);
        if (t % TICK_RATE === 0) this.closeIdle();
    }

    /** Once a second: free the slots of players who have sent nothing for IDLE_TIMEOUT_MS (a hidden tab, a bot). */
    private closeIdle(): void {
        const now = this.now();
        for (const [ws, p] of this.players) {
            if (now - p.lastInputAt > this.idleTimeoutMs) this.kick(ws, CLOSE_IDLE, 'idle');
        }
    }

    private sendSnapshots(t: number): void {
        for (const p of this.players.values()) {
            const others = this.others;
            others.length = 0;
            for (const o of this.players.values()) if (o !== p) others.push({ id: o.id, ship: o.ship });
            const msg = encodeSnapshot(
                { tick: t, ackSeq: p.ackSeq, inputLead: p.minLead, you: p.ship },
                others,
                this.snapshotBuf,
            );
            p.minLead = NO_INPUT_LEAD;
            try {
                p.ws.send(msg);
            } catch {
                // The socket is closing; webSocketClose will remove the player.
            }
        }
    }
}
