import {
    ASTEROID_COUNT,
    GAME_SIZE,
    MAX_CLIENT_MESSAGE_BYTES,
    MsgType,
    NO_INPUT_LEAD,
    SNAPSHOT_EVERY,
    TICK_MS,
    TICK_RATE,
    VIEW_LEAVE_MARGIN,
    VIEW_RADIUS,
    EffectKind,
    LockKind, MISSILE_LIFE_TICKS, MISSILE_LOCK_TICKS,
    LifeEvent,
    Upgrade,
    applyGains,
    applyUpgrade,
    copyShip,
    createShip,
    heldUpgrades,
    decodeHello,
    decodeRename,
    decodeInput,
    encodeEnter,
    encodeRenamed,
    encodeLeave,
    encodeSnapshot,
    encodeWelcome,
    messageType,
    snapshotBytes,
    type Effect,
    type InputBits,
    type MissileState,
    type OtherShip,
    type ShipState,
} from '@stroids/shared';
import { BOT_TARGET, Bots, type BotHost } from './bots';
import { Combat, type CombatStats } from './Combat';
import { Missiles } from './Missiles';
import { Drops } from './Drops';
import { Lives, type LivesStats } from './lives';
import { Samples, type Summary } from './samples';
import { ShipGrid } from './ShipGrid';
import { sanitizeName } from './validate';

export interface Env {
    WORLD: DurableObjectNamespace;
    /** Close a socket that hasn't said Hello within this long (ms). From wrangler.jsonc vars; tests shorten it. */
    HELLO_TIMEOUT_MS?: string | number;
    /** Close a player who has sent no input for this long (ms). Clients send one at least every 2 s. */
    IDLE_TIMEOUT_MS?: string | number;
    /** "production" (the wrangler.jsonc default) turns dev-only features off and the per-IP cap on. */
    ENV?: string;
    /** Sockets open at once from one client IP, in production. 0 turns the cap off. */
    MAX_CONNECTIONS_PER_IP?: string | number;
    /** Overrides MAX_PLAYERS (load tests: `wrangler dev --var MAX_PLAYERS:1000`). Unset in wrangler.jsonc. */
    MAX_PLAYERS?: string | number;
    /** The bots wanted while a few people are on (BOT_TARGET when unset). 0 turns bots off: tests and load runs use it. */
    BOTS?: string | number;
}

export const DEFAULT_MAX_CONNECTIONS_PER_IP = 8;

/** An input may be stamped at most this many ticks ahead (2 s); further ahead it is dropped. */
export const MAX_INPUT_LEAD = 60;
/**
 * After a stall the loop runs at most this many ticks at once (with every rule, collisions
 * included), then skips ahead; ships alive after a skip get grace (see Lives.skipped).
 */
export const MAX_CATCH_UP = 30;
/**
 * Players the World admits at once; one more gets CLOSE_FULL. This is the production cap: raise it
 * only from a load test (worker/scripts/load.ts), which finds how many ships one World holds.
 * 150 is about half the clumped ceiling measured under `wrangler dev` (352 ships; spread 500): #70.
 */
export const MAX_PLAYERS = 150;
/** Ids are u16 and 0 is nobody, so no cap can go past this, whatever `Env.MAX_PLAYERS` says. */
export const MAX_PLAYERS_LIMIT = 0xfffe;
/** The most bots `Env.BOTS` can ask for. */
export const MAX_BOTS = 64;
/** Tick timings kept for the stats route: 20 s of ticks. */
const TIMING_SAMPLES = 600;
/** Per-socket message budget: inputs come only on change, at most 15/s, so this leaves room for jitter bursts. */
export const MSG_RATE = 60;
export const MSG_BURST = 120;
/**
 * A Rename costs this many messages of that budget (#109): it is told to everyone who has the ship in view,
 * and to everyone if it is in the top 3. A real person renames a few times a visit; this lets 6 go at once and
 * 3 a second after, and a socket sending more is over budget like any flood.
 */
export const RENAME_COST = 20;
/**
 * This many over-budget messages within FLOOD_WINDOW_MS and the socket is closed as a flood.
 * A real client sends at most 15/s and never goes over; 60 drops in a second means sending at
 * least twice the budget. (Not "in a row": the bucket refills a token every 16 ms, so a
 * flooder on a slow host gets one through often enough to reset any run.)
 */
export const FLOOD_STRIKES = 60;
export const FLOOD_WINDOW_MS = 1000;
/**
 * After a stall, for this long, inputs for ticks already run or skipped are dropped as late
 * without spending the budget: they are the ones every client sent while the world was stuck,
 * all arriving at once, and would otherwise read as a flood (a 4 s stall queues 120 each).
 */
export const STALL_SETTLE_MS = 1000;
/** The loop this many ticks behind (100 ms) is a stall, not timer jitter. */
export const STALL_TICKS = 3;
/**
 * Per socket and stall, at most the ticks the stall covered plus this many late inputs go
 * free; past that they spend budget as usual, so the window can't be used to flood.
 */
export const STALL_FREE_SPARE = 30;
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

/**
 * A ship in the world, and what the World needs to run it and show it to others. Most are
 * people (a `Person`, with a socket); a bot is a Player with no socket and no snapshots,
 * whose input comes from a brain (see `addBot`).
 */
interface Player {
    id: number;
    name: string;
    /** Set for a person; a bot has none, so nothing is ever sent to it. */
    ws?: WebSocket;
    ship: ShipState;
    /** The input this ship flies under until the next one replaces it. */
    lastBits: InputBits;
    /**
     * The other players this client has been told about (sent Enter, not yet Leave).
     * Only these appear in its snapshots, and only they hear of this ship's death (Died).
     * Always empty for a bot, which is told nothing.
     */
    visible: Set<Player>;
    /** Marks the players found near this client in the current pass; see sendSnapshots. */
    seen: number;
    /** Dev only (`?loadout=`): the upgrades this ship gets at every spawn. */
    loadout?: Upgrade[];
}

/** A player on a socket: it sends inputs, is rate limited and idles out, and gets snapshots. */
interface Person extends Player {
    ws: WebSocket;
    inputs: InputSlot[];
    lastSeq: number;
    /** Seq of the last input applied by a step. (u32: wraps after 4.5 years at 30 Hz, so never in practice.) */
    ackSeq: number;
    /** When the last valid input arrived, for the idle timeout. */
    lastInputAt: number;
    /** Over-budget messages since strikesAt. */
    strikes: number;
    strikesAt: number;
    /** Late inputs that may still go free in the current stall (`freeStall`). */
    freeLeft: number;
    freeStall: number;
    /** Smallest lead of the inputs received since the last snapshot. */
    minLead: number;
    tokens: number;
    tokensAt: number;
    /** As the last input reported it (any u8): how far behind its predicted tick it draws others. Combat clamps and smooths it. */
    viewLag: number;
}

/** A ship flown by the server itself: `drive` returns its input for tick `t`, like a player's keys. */
export interface Bot extends Player {
    drive(t: number): InputBits;
}

/** Counters for tests and the debug overlay; not part of the game. */
export interface WorldStats extends LivesStats, CombatStats {
    /** People, not bots. */
    players: number;
    bots: number;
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
    /** Renames applied (#109): a name that did not change is not one. */
    renames: number;
    kicked: number;
    snapshotsSent: number;
    snapshotBytes: number;
    othersSent: number;
    enters: number;
    leaves: number;
}

/** What GET /__stats adds in development (see World.getTiming). Times in ms. */
export interface WorldTiming {
    ticks: number;
    /** One whole step: inputs, physics, collisions, snapshots (build and send), once-a-second chores. */
    tickMs: Summary;
    /** The snapshot pass alone, on the ticks that have one. */
    snapshotMs: Summary;
    /** How long after its due time each loop wake-up ran: timer lateness, which includes queued events. */
    lateMs: Summary;
    bytesPerTick: Summary;
    bytesSent: number;
    maxPlayers: number;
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
 * repeats the player's last input if there is none: clients send only when their keys
 * change (and a heartbeat every 2 s), so most ticks have none, and that is not a loss. Inputs that arrive for a tick
 * already stepped are dropped: the client runs ahead of the server (ServerClock) so
 * this is rare, and each snapshot reports how early inputs are arriving.
 */
export class World {
    private epochMs = 0;
    private seed = 0;
    /** The last tick stepped. */
    private tick = 0;
    /** The people: players with a socket, by socket. Only these cap the world, keep the loop going and get messages. */
    private readonly players = new Map<WebSocket, Person>();
    /** Every ship in the world, people and bots, in the order they joined: what steps, collides and is seen. */
    private readonly everyone = new Set<Player>();
    private readonly bots = new Set<Bot>();
    private nextId = 1;
    /** Bots count ids down from the top, people up from 1, so a bot never takes the id a person would have had. */
    private nextBotId = 0xffff;
    private timer: ReturnType<typeof setTimeout> | undefined;
    /** Until when a stall's queued inputs are let through as late, not counted as a flood. */
    private settleUntil = 0;
    /** The current stall: a count, the tick it was noticed at and the ticks it covered. */
    private stallId = 0;
    private stallAt = -1;
    private stallTicks = 0;
    private readonly others: OtherShip[] = [];
    /** Rebuilt on snapshot ticks only; ships move every tick but nobody looks between snapshots. */
    private readonly grid = new ShipGrid<Player>();
    private readonly all: Player[] = [];
    private readonly near: Player[] = [];
    private readonly entering: Player[] = [];
    private pass = 0;
    private readonly maxPlayers: number;
    private readonly botTarget: number;
    /** Made once the seed is known. */
    private brains!: Bots<Bot>;
    private readonly snapshotBuf: ArrayBuffer;
    /** Load test timings (ms; zero in production, where the clock is frozen inside an event), newest last. */
    private readonly tickMs = new Samples(TIMING_SAMPLES);
    private readonly snapshotMs = new Samples(TIMING_SAMPLES / SNAPSHOT_EVERY);
    private readonly lateMs = new Samples(TIMING_SAMPLES);
    private readonly bytesPerTick = new Samples(TIMING_SAMPLES);
    /** Every byte sent to a player so far (snapshots, Enter, Leave, Died, Top). */
    private bytesSent = 0;
    /** Collisions, score and the leader; made once the seed is known. */
    private lives!: Lives<Player>;
    /** Locks (later, firing): updated on snapshot ticks, with the grid. */
    private combat!: Combat<Player>;
    /** Missiles in flight (#79). */
    private missiles!: Missiles<Player>;
    private readonly missilesInView: MissileState[] = [];
    /** The drops lying about, and who takes them (#77). */
    private drops!: Drops<Player>;
    /** Scratch for what a ship held when a weapon killed it. */
    private readonly heldScratch = createShip(0, 0);
    private readonly held: number[] = [];
    /** Dev-only spawn points asked for in the upgrade URL, until Hello. */
    private readonly devSpawn = new Map<WebSocket, { x: number; y: number }>();
    /** Dev-only loadouts asked for in the upgrade URL, until Hello. */
    private readonly devLoadout = new Map<WebSocket, Upgrade[]>();
    private readonly stats: Omit<WorldStats, 'players' | 'bots' | 'sockets' | 'loopRunning' | 'tick' | keyof LivesStats | keyof CombatStats> = {
        loopStarts: 0, ticksRun: 0, applied: 0, droppedLate: 0, droppedEarly: 0, droppedMalformed: 0, droppedRate: 0, renames: 0, kicked: 0,
        snapshotsSent: 0, snapshotBytes: 0, othersSent: 0, enters: 0, leaves: 0,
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
        private readonly env: Env,
        private readonly now: () => number = Date.now,
        /** Tests only: fewer asteroids (0 for an empty sky). Clients must build the same field. */
        private readonly asteroidCount = ASTEROID_COUNT,
    ) {
        this.helloTimeoutMs = Number(env.HELLO_TIMEOUT_MS ?? DEFAULT_HELLO_TIMEOUT_MS);
        this.idleTimeoutMs = Number(env.IDLE_TIMEOUT_MS ?? DEFAULT_IDLE_TIMEOUT_MS);
        this.production = env.ENV === 'production';
        const cap = Math.floor(Number(env.MAX_PLAYERS ?? MAX_PLAYERS));
        this.maxPlayers = Math.max(1, Math.min(MAX_PLAYERS_LIMIT, Number.isFinite(cap) ? cap : MAX_PLAYERS));
        const botCap = Math.floor(Number(env.BOTS ?? BOT_TARGET));
        this.botTarget = Math.max(0, Math.min(MAX_BOTS, Number.isFinite(botCap) ? botCap : BOT_TARGET));
        // A ship has at most a flight's worth of missiles out, one per missile lock (#111), and one more if it dies and finds a launcher again.
        const ships = this.maxPlayers + this.botTarget;
        this.snapshotBuf = new ArrayBuffer(snapshotBytes(ships, (Math.ceil(MISSILE_LIFE_TICKS / MISSILE_LOCK_TICKS) + 1) * ships));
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
            this.lives = new Lives(seed, this.asteroidCount);
            this.combat = new Combat(this.lives.index);
            this.drops = new Drops(this.combat);
            this.combat.onRockBreak = (index, landTick, players, send) => {
                this.drops.fromRock(this.lives.index.field, index, landTick, players, send);
            };
            this.missiles = new Missiles(this.lives.index, this.combat);
            this.brains = new Bots(this.botHost(), seed, this.botTarget);
            this.tick = this.tickAt(this.now());
        });
    }

    async fetch(request: Request): Promise<Response> {
        if (!this.production && new URL(request.url).pathname === '/__stats') {
            const ticks = Number(new URL(request.url).searchParams.get('ticks')) || TIMING_SAMPLES;
            return Response.json({ ...this.getStats(), timing: this.getTiming(ticks) });
        }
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
        const spawn = devSpawnFrom(this.env, request.url);
        if (spawn) this.devSpawn.set(server, spawn);
        const loadout = devLoadoutFrom(this.env, request.url);
        if (loadout) this.devLoadout.set(server, loadout);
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
        if (player && this.lateFromStall(player, message)) {
            this.stats.droppedLate++;
            return;
        }
        const cost = typeof message !== 'string' && messageType(message) === MsgType.Rename ? RENAME_COST : 1;
        if (player && !this.spendToken(player, cost)) {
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
            case MsgType.Rename: return this.onRename(player, message);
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
            ...this.lives.stats,
            ...this.combat.stats,
            players: this.players.size,
            bots: this.bots.size,
            sockets: this.ctx.getWebSockets().length,
            loopRunning: this.timer !== undefined,
            kicked: this.stats.kicked,
            tick: this.tick,
        };
    }

    /** Timings over the newest `ticks` ticks: what the load test reads. All zero in production. */
    getTiming(ticks: number): WorldTiming {
        return {
            ticks: Math.min(ticks, TIMING_SAMPLES),
            tickMs: this.tickMs.summary(ticks),
            snapshotMs: this.snapshotMs.summary(Math.ceil(ticks / SNAPSHOT_EVERY)),
            lateMs: this.lateMs.summary(ticks),
            bytesPerTick: this.bytesPerTick.summary(ticks),
            bytesSent: this.bytesSent,
            maxPlayers: this.maxPlayers,
        };
    }

    // --- players ---

    private onHello(ws: WebSocket, message: ArrayBuffer): void {
        const hello = decodeHello(message);
        if (!hello || this.players.has(ws)) {
            this.stats.droppedMalformed++;
            return;
        }
        if (this.players.size >= this.maxPlayers) {
            this.kick(ws, CLOSE_FULL, 'world full');
            return;
        }
        if (!this.timer) this.startLoop();
        // Ids wrap at 0xffff; skip any still in use (at most maxPlayers are, so this ends).
        const used = new Set<number>();
        for (const q of this.everyone) used.add(q.id);
        let id = this.nextId;
        while (used.has(id)) id = (id % 0xffff) + 1;
        this.nextId = (id % 0xffff) + 1;
        const ship = createShip(0, 0, Math.floor(Math.random() * 4096));
        const player: Person = {
            id, name: sanitizeName(hello.name), ws, ship,
            inputs: Array.from({ length: RING }, () => ({ tick: -1, seq: 0, bits: 0 })),
            lastSeq: 0, lastBits: 0, ackSeq: 0, minLead: NO_INPUT_LEAD, lastInputAt: this.now(), strikes: 0, strikesAt: 0, freeLeft: 0, freeStall: 0,
            tokens: MSG_BURST, tokensAt: this.now(), viewLag: 0,
            visible: new Set(), seen: 0,
        };
        this.lives.spawn(player, this.tick, this.devSpawn.get(ws));
        this.devSpawn.delete(ws);
        player.loadout = this.devLoadout.get(ws);
        this.devLoadout.delete(ws);
        for (const u of player.loadout ?? []) applyUpgrade(player.ship, u);
        this.players.set(ws, player);
        this.everyone.add(player);
        this.brains.sync(this.players.size);
        ws.send(encodeWelcome({ you: id, tick: this.tick, epochMs: this.epochMs, seed: this.seed }));
        ws.send(this.lives.topMessage());
        // Before any snapshot: the rocks gone now or about to go, so the first prediction meets the same field.
        const broken = this.combat.brokenMessage(this.tick);
        if (broken) ws.send(broken);
        const drops = this.drops.listMessage();
        if (drops) ws.send(drops);
    }

    /**
     * A new name for a ship already in the world (#109): its score, upgrades and place are kept. Everyone who has the ship in
     * view hears Renamed, and everyone hears Top again if it is in the top 3, so every name a client keeps follows. Ships
     * that come into view later get the new name in their Enter.
     */
    private onRename(player: Person | undefined, message: ArrayBuffer): void {
        const rename = decodeRename(message);
        if (!player || !rename) {
            this.stats.droppedMalformed++;
            return;
        }
        const name = sanitizeName(rename.name);
        if (name === player.name) return;
        player.name = name;
        this.stats.renames++;
        const told = encodeRenamed(player.id, name);
        for (const q of this.players.values()) if (q.visible.has(player)) this.trySend(q, told);
        if (this.lives.top.includes(player)) {
            const top = this.lives.topMessage();
            for (const q of this.players.values()) this.trySend(q, top);
        }
    }

    private onInput(player: Person | undefined, message: ArrayBuffer): void {
        const input = decodeInput(message);
        if (!player || !input || input.seq <= player.lastSeq) {
            this.stats.droppedMalformed++;
            return;
        }
        player.lastSeq = input.seq;
        player.lastInputAt = this.now();
        player.viewLag = input.viewLag;
        // A newer input for an earlier tick means the client's clock jumped back: the inputs it
        // queued for later ticks are from the time it abandoned, so they go (even if this one is
        // late). It sends only on change, so nothing else would replace them.
        // (Only ticks not yet stepped: at most MAX_INPUT_LEAD of them, whatever tick it names.)
        for (let t = Math.max(input.tick, this.tick) + 1; t <= this.tick + MAX_INPUT_LEAD; t++) {
            const queued = player.inputs[t & RING_MASK];
            if (queued.tick === t && queued.seq < input.seq) queued.tick = -1;
        }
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
        this.devSpawn.delete(ws);
        this.devLoadout.delete(ws);
        const p = this.players.get(ws);
        if (p) this.removeShip(p);
        this.players.delete(ws);
        this.brains.sync(this.players.size);
        if (this.players.size === 0) this.stopLoop();
    }

    private removeShip(p: Player): void {
        this.lives.forget(p);
        this.combat.forget(p);
        this.missiles.forget(p);
        this.everyone.delete(p);
    }

    /**
     * Put a bot in the world: a ship with no socket, flown by `drive` (its input for each tick)
     * through the same `Lives.step` as everyone's. It is seen by people like any ship, hears
     * nothing, never counts toward the cap, never keeps the loop going and has no idle
     * timeout. Returns the handle `removeBot` takes.
     */
    addBot(name: string, drive: (t: number) => InputBits, at?: { x: number; y: number }): Bot {
        const used = new Set<number>();
        for (const q of this.everyone) used.add(q.id);
        let id = this.nextBotId;
        while (used.has(id)) id = id <= 1 ? 0xffff : id - 1;
        this.nextBotId = id <= 1 ? 0xffff : id - 1;
        const bot: Bot = { id, name, ship: createShip(0, 0), lastBits: 0, visible: new Set(), seen: 0, drive };
        this.lives.spawn(bot, this.tick, at);
        this.everyone.add(bot);
        this.bots.add(bot);
        return bot;
    }

    /** What `Bots` sees of the World. */
    private botHost(): BotHost<Bot> {
        const world = this;
        return {
            get tick() { return world.tick; },
            index: this.lives.index,
            people: () => this.players.values(),
            shipsNear: (x, y, r, out) => this.grid.query(x, y, r, out as Player[]),
            addBot: (name, drive, at) => this.addBot(name, drive, at),
            removeBot: (bot) => this.removeBot(bot),
            respawn: (bot, t, at) => this.lives.respawn(bot, t, at),
            has: (ship) => this.everyone.has(ship as Player),
            lockedBy: (bot) => this.combat.lockerOf(bot),
            lockedShip: (bot) => this.combat.lockTarget(bot),
            canFire: (bot, t, rocks) => {
                if (!this.combat.locked(bot, t)) return false;
                const kind = this.combat.lockOf(bot).kind;
                return kind === LockKind.Ship || (!!rocks && kind === LockKind.Rock);
            },
            drops: () => this.drops.list,
            canFireMissile: (bot, t) => bot.ship.missile && this.combat.locked(bot, t, MISSILE_LOCK_TICKS) && this.combat.lockOf(bot).kind === LockKind.Ship
                && this.combat.seen(bot),
            missileChasing: (bot) => this.missiles.chasing(bot),
        };
    }

    removeBot(bot: Bot): void {
        this.bots.delete(bot);
        this.removeShip(bot);
    }

    /**
     * True for an input that comes during or just after a stall for a tick already run or
     * that will be skipped: late whatever it says, so it is dropped without costing budget,
     * up to the stall's ticks plus STALL_FREE_SPARE per socket (what a real client queued).
     * Past that, and outside a stall, this is false and the budget applies as usual.
     */
    private lateFromStall(p: Person, message: ArrayBuffer | string): boolean {
        if (typeof message === 'string' || messageType(message) !== MsgType.Input) return false;
        const now = this.now();
        const wall = this.tickAt(now);
        const stalled = wall - this.tick > STALL_TICKS;
        if (!stalled && now >= this.settleUntil) return false;
        if (stalled) this.noteStall(wall);
        const input = decodeInput(message);
        if (input === null || input.tick > Math.max(this.tick, wall - MAX_CATCH_UP)) return false;
        if (p.freeStall !== this.stallId) {
            p.freeStall = this.stallId;
            p.freeLeft = this.stallTicks + STALL_FREE_SPARE;
        }
        if (p.freeLeft <= 0) return false;
        p.freeLeft--;
        return true;
    }

    /** A stall seen (by the tick or by a message, whichever first), `wall` the tick it is now. */
    private noteStall(wall: number): void {
        if (this.stallAt === this.tick) return;
        this.stallAt = this.tick;
        this.stallId++;
        this.stallTicks = wall - this.tick;
    }

    private spendToken(p: Person, cost = 1): boolean {
        const t = this.now();
        p.tokens = Math.min(MSG_BURST, p.tokens + ((t - p.tokensAt) * MSG_RATE) / 1000);
        p.tokensAt = t;
        if (p.tokens < cost) return false;
        p.tokens -= cost;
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
        const now = this.now();
        const target = this.tickAt(now);
        this.lateMs.push(now - (this.epochMs + (this.tick + 1) * TICK_MS));
        if (target - this.tick > STALL_TICKS) {
            // A stall (any catch-up, not just a skip). The world was stuck, not the clients:
            // forgive whatever their queued messages cost, and let the late ones settle.
            for (const p of this.players.values()) {
                p.tokens = MSG_BURST;
                p.tokensAt = now;
                p.strikes = 0;
            }
            this.settleUntil = now + STALL_SETTLE_MS;
            this.noteStall(target);
        }
        if (target - this.tick > MAX_CATCH_UP) {
            const from = this.tick;
            this.tick = target - MAX_CATCH_UP;
            this.lives.skipped(this.everyone);
            this.combat.skipped(from, this.tick);
        }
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
        const started = performance.now();
        const bytesBefore = this.bytesSent;
        this.stats.ticksRun++;
        const { combat } = this;
        combat.land(t);
        for (const p of this.players.values()) {
            const slot = p.inputs[t & RING_MASK];
            if (slot.tick === t) {
                p.lastBits = slot.bits;
                p.ackSeq = slot.seq;
                this.stats.applied++;
            }
        }
        for (const b of this.bots) {
            // A brain that throws loses that bot its input for the tick (and is counted and logged), as a
            // ship that throws in Lives.step does: it must not cost every other ship its tick.
            try {
                b.lastBits = b.drive(t);
            } catch (err) {
                b.lastBits = 0;
                this.lives.stats.lifeErrors++;
                console.error('bot drive failed', b.id, err);
            }
        }
        for (const p of this.everyone) {
            const effects = combat.effectsOf(p);
            // What a weapon would take from this ship, as it is when the hit lands (upgrades landing this tick count).
            const held = effects.length > 0 && p.ship.alive ? this.heldBefore(p, effects) : undefined;
            const e = this.lives.step(p, p.lastBits, t, effects);
            // Its bubble stopped a small rock (#112): the rock breaks for everyone, telegraphed.
            if (e === LifeEvent.Stopped) combat.rammed(p.ship.rammed, t, this.everyone, this.trySendTo);
            if (e === LifeEvent.Killed) {
                combat.killed(this.lives.killer, t, this.everyone, this.trySendTo);
                if (held) this.drops.fromKill(p.ship.x, p.ship.y, held, t, this.everyone, this.trySendTo);
            }
            if ((e === LifeEvent.Died || e === LifeEvent.Killed) && p.loadout) {
                // Dev only: the loadout again at the respawn, telegraphed like any upgrade.
                for (const u of p.loadout) combat.telegraph(p, p.ship.respawnTick, { kind: EffectKind.Upgrade, value: u }, this.trySendTo);
            }
        }
        this.drops.step(t, this.everyone, this.trySendTo);
        // Fire after everyone has flown this tick: a bolt is decided from where things are now.
        // The missile first: Q and E on a lock that has charged both fire the missile (#111).
        this.missiles.fire(this.everyone, t);
        combat.fire(this.everyone, t, this.trySendTo);
        // Missiles out already fly this tick (a hit lands on the next); new ones fly from the next.
        this.missiles.step(this.everyone, t, this.trySendTo);
        this.lives.endTick(this.everyone, t, this.trySendTo);
        this.combat.record(this.everyone, t);
        if (t % SNAPSHOT_EVERY === 0) {
            const snapshotStarted = performance.now();
            this.sendSnapshots(t);
            this.snapshotMs.push(performance.now() - snapshotStarted);
        }
        if (t % TICK_RATE === 0) this.closeIdle();
        this.tickMs.push(performance.now() - started);
        this.bytesPerTick.push(this.bytesSent - bytesBefore);
    }

    /** The upgrades `p` has once `effects` have landed on it, before anything kills it: what it could leave behind. */
    private heldBefore(p: Player, effects: readonly Effect[]): readonly number[] {
        applyGains(copyShip(p.ship, this.heldScratch), effects);
        return heldUpgrades(this.heldScratch, this.held);
    }

    /** Once a second: free the slots of players who have sent nothing for IDLE_TIMEOUT_MS (a hidden tab, a bot). */
    private closeIdle(): void {
        const now = this.now();
        for (const [ws, p] of this.players) {
            if (now - p.lastInputAt > this.idleTimeoutMs) this.kick(ws, CLOSE_IDLE, 'idle');
        }
    }

    private sendSnapshots(t: number): void {
        const { all, near, entering, others, grid } = this;
        all.length = 0;
        for (const p of this.everyone) all.push(p);
        grid.build(all);
        this.combat.update(all, grid, t);
        this.missiles.beginSnapshots();
        const enterR2 = VIEW_RADIUS * VIEW_RADIUS;
        const keepR = VIEW_RADIUS + VIEW_LEAVE_MARGIN;
        // Everyone is in the grid to be seen, but only people look: a bot is told nothing.
        for (const p of this.players.values()) {
            // Who is in view now: anyone within VIEW_RADIUS, and whoever was already in
            // view until they are VIEW_LEAVE_MARGIN farther.
            const pass = ++this.pass;
            others.length = 0;
            entering.length = 0;
            grid.query(p.ship.x, p.ship.y, keepR, near);
            for (const o of near) {
                if (o === p) continue;
                if (!p.visible.has(o)) {
                    const dx = o.ship.x - p.ship.x;
                    const dy = o.ship.y - p.ship.y;
                    if (dx * dx + dy * dy > enterR2) continue;
                    entering.push(o);
                }
                o.seen = pass;
                others.push({ id: o.id, ship: o.ship, threat: this.combat.threat(o, p, t) });
            }
            // Leave first, then Enter, then the snapshot that holds the new ships: the
            // socket keeps order, so the client has met every id before it sees its state.
            for (const o of p.visible) {
                if (o.seen !== pass) {
                    p.visible.delete(o);
                    this.trySend(p, encodeLeave(o.id));
                    this.stats.leaves++;
                }
            }
            for (const o of entering) {
                p.visible.add(o);
                this.trySend(p, encodeEnter(o.id, o.name));
                this.stats.enters++;
            }
            const msg = encodeSnapshot(
                {
                    tick: t, ackSeq: p.ackSeq, inputLead: p.minLead,
                    top: this.lives.topRows, yourRank: this.lives.rankOf(p),
                    lock: this.combat.lockOf(p), you: p.ship,
                },
                others,
                this.snapshotBuf,
                this.missiles.inView(p, this.missilesInView),
            );
            p.minLead = NO_INPUT_LEAD;
            this.trySend(p, msg);
            this.stats.snapshotsSent++;
            this.stats.snapshotBytes += msg.byteLength;
            this.stats.othersSent += others.length;
        }
    }

    private readonly trySendTo = (p: Player, msg: ArrayBuffer): void => this.trySend(p, msg);

    private trySend(p: Player, msg: ArrayBuffer | Uint8Array): void {
        if (!p.ws) return; // a bot
        try {
            p.ws.send(msg);
            this.bytesSent += msg.byteLength;
        } catch {
            // The socket is closing; webSocketClose will remove the player.
        }
    }
}

/**
 * The spawn point a `/ws?spawn=x,y` upgrade asks for, honoured only when ENV is "development"
 * (`npm run dev`, and the tests): it lets a script park a ship in a rock's path for a video.
 */
export function devSpawnFrom(env: Env, url: string): { x: number; y: number } | undefined {
    return env.ENV === 'development' ? parseSpawn(new URL(url).searchParams.get('spawn')) : undefined;
}

/**
 * The loadout a `/ws?loadout=lasers:3,bubble:1` upgrade asks for, honoured only when ENV is
 * "development", like `?spawn=`: upgrades the ship gets at every spawn, for tests and videos. Keys
 * are lasers, thrusters, bubble and missile, each with a count; anything else is ignored.
 */
export function devLoadoutFrom(env: Env, url: string): Upgrade[] | undefined {
    if (env.ENV !== 'development') return undefined;
    const q = new URL(url).searchParams.get('loadout');
    if (!q) return undefined;
    const kinds: Record<string, Upgrade> = { lasers: Upgrade.Laser, thrusters: Upgrade.Thrusters, bubble: Upgrade.Bubble, missile: Upgrade.Missile };
    const out: Upgrade[] = [];
    for (const part of q.split(',')) {
        const [key, n] = part.split(':');
        const kind = kinds[key];
        // lasers:3 means three in all, and a ship starts with one.
        const count = Math.min(3, Math.max(0, Math.floor(Number(n ?? 1)) || 0)) - (kind === Upgrade.Laser ? 1 : 0);
        if (kind) for (let i = 0; i < count; i++) out.push(kind);
    }
    return out.length ? out : undefined;
}

/** `x,y` inside the walls, or undefined. */
function parseSpawn(q: string | null): { x: number; y: number } | undefined {
    const m = q?.match(/^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/);
    if (!m) return undefined;
    const x = Number(m[1]);
    const y = Number(m[2]);
    return x <= GAME_SIZE && y <= GAME_SIZE ? { x, y } : undefined;
}
