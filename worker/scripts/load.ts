// Load test: N bots, each a real client Session (clock, prediction, interpolation) on a real WebSocket,
// ramping up in steps against one World. Prints a table every --window seconds and a summary per step.
//
//   X_LOCAL_EXPLORER=false X_LOCAL_OBSERVABILITY=false npm run dev --workspace worker -- --var MAX_PLAYERS:1000 --var BOTS:0 --port 8841
//   npm run load --workspace worker -- --url ws://localhost:8841/ws --steps 50,100,200,400 --layout spread
//
// `--var BOTS:0` keeps the World's own bots (worker/src/bots.ts) out of a measurement of how many people it holds; the
// run warns if /stats shows any. Start wrangler with those two X_LOCAL variables set. Wrangler 4.177 run by an AI agent turns on a local
// "explorer" that records a trace for every WebSocket message; past about 15 MB/s of snapshots it backs up
// ("error exporting spans to the OTLP collector") and wedges the World. That is the tool, not the game.
//
// One Node process drives about 250 bots that see few others (spread) or 100 that see many (clumped) before its
// own CPU shows in "lg lag p99". For more, start several processes at once with --index-base 0, 1000, 2000 ...
// (only the first needs --pid and the stats route: give the rest --stats-url none) and add their columns.
//
// Everything needed to read a result comes from the client side (snapshot rate and intervals, bytes, RTT,
// closes), so the same command works against a deployed World. Against `wrangler dev` (ENV=development) it
// also polls GET /stats for the server's own tick time, and `--pid` adds workerd's CPU and memory.
//
//   --url <ws|wss|http|https>   the World's /ws (default ws://localhost:8787/ws)
//   --max-bots N                most bots at once (default 100); the steps never go past it
//   --steps a,b,c               bot counts to ramp through (default 50,100,200,400,800), cut at --max-bots
//   --step-seconds S            hold each step this long once its bots are in (default 30)
//   --input-mode on-change|30hz what bots send: the real client's on-change inputs (default), or one every tick
//   --max-messages N            hard cap on messages sent by all bots (Hello included); at N every bot stops (default 2,000,000)
//   --layout spread|clumped     fly across the whole world, or hover in one crowd (default spread)
//   --connect-rate N            bots opened per second while ramping (default 25)
//   --window S                  seconds per table row (default 5)
//   --stats-url <url|none>      the dev-only stats route (default: /stats beside --url, on localhost only)
//   --pid a,b                   workerd process ids: adds their CPU% and RSS to the table (local only)
//   --json <file>               every row and step summary as JSON, for charts
//   --md <file>                 the summary tables and message total as Markdown (for a CI job summary)
//   --frame-hz N                how often each bot runs its client frame (default 30)
//   --abort-on-link             stop when our own link or CPU saturates, and say "link-limited at N bots" (not a ceiling)
//   --link-lag-ms N             event-loop lag p99 that counts as saturated (default 100)
//   --link-behind-ms N          snapshots arriving this far behind wall time (default 500) count as saturated
//   --link-mbps N               your download link in megabits/s: 80% of it counts as saturated (default: unknown)
//   --index-base N              number this process's bots from N, so a second process (more load than one core drives) flies different paths
//   --estimate                  print the plan and the download each step needs, and exit without connecting
//
// Telling the World saturating from our own link saturating: every row has "behind ms" (how far snapshot ticks
// have drifted behind wall time since the bots joined), "MB/s in" against what the ships in view predict ("exp"),
// and the event-loop lag. Behind with high lag or a full link is us; behind with idle lag and a healthy "wake p99"
// (local runs) is the World. Run spread first (cheap to download); clumped only at small counts.
// A dropped bot reconnects after a backoff, and "recon" counts those.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType, TICK_MS, TICK_RATE, angleDelta,
    decodeDied, decodeEnter, decodeLeader, decodeLeave, decodeSnapshot, decodeWelcome, encodeHello, encodeInput, messageType,
    SNAPSHOT_EVERY, VIEW_RADIUS, VIEW_LEAVE_MARGIN, GAME_SIZE, snapshotBytes,
    type InputBits, type Welcome,
} from '@stroids/shared';
import { Session } from '../../client/src/net/Session';
import type { Pose } from '../../client/src/predict/Predictor';

// ---------------------------------------------------------------- options

const argv = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i];
    if (!k.startsWith('--')) throw new Error(`bad argument ${k}; see the header of load.ts`);
    // A flag with no value (--abort-on-link, --estimate) is true.
    const next = process.argv[i + 1];
    if (next === undefined || next.startsWith('--')) argv.set(k.slice(2), 'true');
    else argv.set(k.slice(2), process.argv[++i]);
}
const num = (k: string, d: number) => {
    const v = Number(argv.get(k) ?? d);
    if (!Number.isFinite(v) || v < 0) throw new Error(`--${k} must be a number, got ${argv.get(k)}`);
    return v;
};
const wsUrl = new URL(argv.get('url') ?? 'ws://localhost:8787/ws');
if (wsUrl.protocol === 'http:') wsUrl.protocol = 'ws:';
if (wsUrl.protocol === 'https:') wsUrl.protocol = 'wss:';
if (wsUrl.pathname === '/') wsUrl.pathname = '/ws';
// "localhost" goes through a name lookup on every connection, which sometimes stalls here: use the address.
if (wsUrl.hostname === 'localhost') wsUrl.hostname = '127.0.0.1';
const local = ['localhost', '127.0.0.1', '[::1]'].includes(wsUrl.hostname);
const maxBots = Math.max(1, Math.floor(num('max-bots', 100)));
const stepSeconds = num('step-seconds', 30);
const maxMessages = Math.floor(num('max-messages', 2_000_000));
const connectRate = Math.max(1, num('connect-rate', 25));
const windowS = Math.max(1, num('window', 5));
const frameHz = Math.max(1, num('frame-hz', 30));
const inputMode = argv.get('input-mode') ?? 'on-change';
if (inputMode !== 'on-change' && inputMode !== '30hz') throw new Error('--input-mode must be on-change or 30hz');
const layout = argv.get('layout') ?? 'spread';
if (layout !== 'spread' && layout !== 'clumped') throw new Error('--layout must be spread or clumped');
const steps = [...new Set(
    (argv.get('steps') ?? '50,100,200,400,800').split(',').map(Number).filter((n) => n > 0 && n < maxBots).concat(maxBots),
)].sort((a, b) => a - b);
const statsArg = argv.get('stats-url') ?? (local ? `http://${wsUrl.host}/stats` : 'none');
const statsUrl = statsArg === 'none' ? undefined : statsArg;
const pids = (argv.get('pid') ?? '').split(',').filter(Boolean).map(Number);
const indexBase = Math.floor(num('index-base', 0));
const abortOnLink = argv.has('abort-on-link');
const linkLagMs = num('link-lag-ms', 100);
const linkBehindMs = num('link-behind-ms', 500);
const linkMbps = num('link-mbps', 0);

// ---------------------------------------------------------------- small helpers

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function quantile(sorted: Float64Array | number[], q: number): number {
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
}
const sortedCopy = (a: number[]) => Float64Array.from(a).sort();
const f = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '-');

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ---------------------------------------------------------------- bots

const JOIN_TIMEOUT_MS = 10_000;
const WORLD_CENTER = 5000;
/** Clumped bots hover in a disc this wide: every one is in every other's view (VIEW_RADIUS 1000). */
const CLUMP_RADIUS = 350;

let totalSent = 0;
let capped = false;
let reconnects = 0;
const closes = new Map<string, number>();
const noteClose = (what: string) => closes.set(what, (closes.get(what) ?? 0) + 1);

class Bot {
    session!: Session;
    readonly pose: Pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
    ws: WebSocket | undefined;
    welcomed = false;
    open = false;
    helloAt = 0;
    helloRttMs = 0;
    private readonly random: () => number;
    private seq = 0;
    private stopped = false;
    private backoffMs = 1000;
    // Snapshot ticks against wall time, for the "behind" column: the offset now minus the offset when we joined.
    private baseOffset = NaN;
    private baseSum = 0;
    private baseN = 0;
    offsetSum = 0;
    offsetN = 0;
    private lastSentTick = -1;
    private target = { x: WORLD_CENTER, y: WORLD_CENTER };
    private retargetAt = 0;
    private idleUntil = 0;
    private bits: InputBits = 0;
    private lastFrameAt = 0;
    // Counters since the window began.
    lastSnapshotAt = 0;
    snapshots = 0;
    bytesIn = 0;
    others = 0;
    firstTick = -1;
    firstTickAt = 0;
    lastTick = -1;
    lastTickAt = 0;
    /** Mean snapshot-tick offset this window minus the baseline, ms; NaN until the baseline is set. */
    behindMs(): number {
        return this.offsetN && !Number.isNaN(this.baseOffset) ? this.offsetSum / this.offsetN - this.baseOffset : NaN;
    }

    constructor(readonly index: number, private readonly onInterval: (ms: number) => void) {
        this.random = rng(0x10ad + index * 7919);
    }

    /** A fresh session (a reconnect starts over, as the real client does) and a fresh socket. */
    connect(): void {
        if (this.stopped) return;
        this.session = new Session((seq, tick, bits, viewLag) => {
            // 30hz mode sends its own input every tick (below); the session's on-change sends are dropped.
            if (inputMode === 'on-change') this.send(encodeInput(seq, tick, bits, viewLag));
        });
        this.seq = 0;
        this.lastSentTick = -1;
        this.baseOffset = NaN;
        this.baseSum = this.baseN = 0;
        this.lastSnapshotAt = 0;
        this.firstTick = -1;
        const url = new URL(wsUrl);
        if (layout === 'clumped') {
            // Dev only (ENV=development honours it; a deployed World ignores it): start inside the crowd.
            const a = this.random() * Math.PI * 2;
            const r = Math.sqrt(this.random()) * CLUMP_RADIUS;
            url.searchParams.set('spawn', `${(WORLD_CENTER + Math.cos(a) * r).toFixed(1)},${(WORLD_CENTER + Math.sin(a) * r).toFixed(1)}`);
        }
        let ws: WebSocket;
        try {
            ws = new WebSocket(url.href);
        } catch {
            noteClose('connect failed');
            this.scheduleReconnect();
            return;
        }
        this.ws = ws;
        ws.binaryType = 'arraybuffer';
        // No Welcome in 10 s (a handshake that hangs, a World too busy to answer): drop the socket and try again.
        setTimeout(() => {
            if (ws === this.ws && !this.welcomed && !this.stopped) ws.close();
        }, JOIN_TIMEOUT_MS);
        ws.onopen = () => {
            this.open = true;
            this.helloAt = performance.now();
            this.send(encodeHello(`bot${this.index}`));
        };
        ws.onmessage = (e) => {
            if (ws === this.ws) this.onMessage(e.data as ArrayBuffer);
        };
        // An error is always followed by a close; the close handles both.
        ws.onerror = () => {};
        ws.onclose = (e) => {
            if (ws !== this.ws || this.stopped) return;
            noteClose(this.open ? `closed ${e.code}${e.reason ? ` ${e.reason}` : ''}` : 'connect failed');
            this.open = false;
            this.welcomed = false;
            this.scheduleReconnect();
        };
    }

    /** After a drop: wait (doubling up to 15 s, with jitter) and join again; counted in `reconnects`. */
    private scheduleReconnect(): void {
        if (this.stopped || capped) return;
        const wait = this.backoffMs * (0.75 + this.random() * 0.5);
        this.backoffMs = Math.min(15_000, this.backoffMs * 2);
        setTimeout(() => {
            if (this.stopped || capped) return;
            reconnects++;
            this.connect();
        }, wait);
    }

    stop(): void {
        this.stopped = true;
        this.open = false;
        this.welcomed = false;
        try {
            this.ws?.close();
        } catch {
            // Already closed.
        }
    }

    private send(data: ArrayBuffer | Uint8Array): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        if (capped) return;
        if (totalSent >= maxMessages) {
            capped = true;
            return;
        }
        totalSent++;
        this.ws.send(data);
    }

    private onMessage(data: ArrayBuffer): void {
        const now = performance.now();
        const type = messageType(data);
        this.bytesIn += data.byteLength;
        const s = this.session;
        if (type === MsgType.Snapshot) {
            const snap = decodeSnapshot(data);
            if (!snap || !s.welcome) return;
            const offset = now - snap.tick * TICK_MS;
            this.offsetSum += offset;
            this.offsetN++;
            if (Number.isNaN(this.baseOffset)) {
                // The first 30 snapshots (2 s) set the baseline: how far behind a healthy link runs.
                this.baseSum += offset;
                if (++this.baseN >= 30) this.baseOffset = this.baseSum / this.baseN;
            }
            if (this.lastSnapshotAt) this.onInterval(now - this.lastSnapshotAt);
            this.lastSnapshotAt = now;
            this.snapshots++;
            this.others += snap.others.length;
            if (this.firstTick < 0) {
                this.firstTick = snap.tick;
                this.firstTickAt = now;
            }
            this.lastTick = snap.tick;
            this.lastTickAt = now;
            s.onSnapshot(snap, now);
        } else if (type === MsgType.Welcome) {
            const w: Welcome | null = decodeWelcome(data);
            if (!w) return;
            this.helloRttMs = now - this.helloAt;
            this.backoffMs = 1000;
            s.onWelcome(w, this.helloRttMs, now);
            this.welcomed = true;
            this.lastFrameAt = now;
        } else if (type === MsgType.Enter) {
            const m = decodeEnter(data);
            if (m) s.onEnter(m);
        } else if (type === MsgType.Leave) {
            const m = decodeLeave(data);
            if (m) s.onLeave(m);
        } else if (type === MsgType.Died) {
            const m = decodeDied(data);
            if (m) s.onDied(m);
        } else if (type === MsgType.Leader) {
            const m = decodeLeader(data);
            if (m) s.onLeader(m);
        }
    }

    /** Pick where to fly next, or sit idle for a moment. */
    private retarget(now: number): void {
        const r = this.random;
        this.retargetAt = now + 4000 + r() * 8000;
        if (r() < 0.15) {
            this.idleUntil = now + 1000 + r() * 2000;
            return;
        }
        if (layout === 'clumped') {
            const a = r() * Math.PI * 2;
            const d = Math.sqrt(r()) * CLUMP_RADIUS;
            this.target = { x: WORLD_CENTER + Math.cos(a) * d, y: WORLD_CENTER + Math.sin(a) * d };
        } else {
            this.target = { x: 400 + r() * 9200, y: 400 + r() * 9200 };
        }
    }

    /** One client frame: steer toward the target, run the session's prediction, and (30hz mode) send this tick's input. */
    frame(now: number): void {
        if (!this.welcomed || !this.session.latest) return;
        if (now >= this.retargetAt) this.retarget(now);
        const pose = this.pose;
        let bits: InputBits = 0;
        if (now >= this.idleUntil) {
            const want = Math.round((Math.atan2(this.target.y - pose.y, this.target.x - pose.x) / (2 * Math.PI)) * 4096);
            const turn = angleDelta(want, Math.round(pose.angle));
            if (turn > 60) bits |= INPUT_RIGHT;
            else if (turn < -60) bits |= INPUT_LEFT;
            if (Math.abs(turn) < 600) bits |= INPUT_THRUST;
        }
        this.bits = bits;
        const dt = now - this.lastFrameAt;
        this.lastFrameAt = now;
        this.session.frame(now, dt, bits, pose);
        if (inputMode === '30hz') {
            const p = this.session.predictor;
            // One input for each tick the predictor has just stepped (the same stamp the real client would use).
            for (let t = Math.max(this.lastSentTick + 1, p.tick); t <= p.tick; t++) this.send(encodeInput(++this.seq, t, bits));
            this.lastSentTick = Math.max(this.lastSentTick, p.tick);
        }
    }
}

// ---------------------------------------------------------------- windows

/** What the bots saw in one window (a few seconds), mergeable for a step's summary. */
interface Window {
    at: number;
    seconds: number;
    step: number;
    bots: number;
    welcomed: number;
    tickHz: number;
    snapPerSecPerBot: number;
    othersPerSnap: number;
    intervals: number[];
    snapP50: number;
    snapP99: number;
    snapMax: number;
    kbInPerSecPerBot: number;
    msgOutPerSecPerBot: number;
    rttP50: number;
    rttP95: number;
    lateInputs: number;
    closed: number;
    reconnects: number;
    /** Median over bots of how far snapshot ticks drifted behind wall time (ms). */
    behindMs: number;
    /** All bots' download this window, and what their ships in view predict, MB/s. */
    mbIn: number;
    mbExpected: number;
    /** Signals that our own link or CPU is saturated: L event-loop lag, B falling behind, M link full. */
    link: string;
    /** 1-minute load average of this machine, and its CPU count: other work competing for the CPUs shows here. */
    load1: number;
    messagesTotal: number;
    loopLagP99: number;
    loadgenCpuPct: number;
    server?: ServerRow;
}

interface ServerRow {
    tickP50: number; tickMean: number; tickP99: number; tickMax: number;
    snapP50: number; snapP99: number;
    lateP99: number; kbPerTick: number;
    players: number; sockets: number;
    cpuPct?: number; rssMb?: number;
}

const bots: Bot[] = [];
let windowIntervals: number[] = [];
const onInterval = (ms: number) => windowIntervals.push(ms);
const loopLag = monitorEventLoopDelay({ resolution: 10 });
loopLag.enable();

let warnedBots = false;
let lastStats: { counters: Record<string, number> } | undefined;
async function fetchServer(ticks: number): Promise<ServerRow | undefined> {
    if (!statsUrl) return undefined;
    try {
        const res = await fetch(`${statsUrl}?ticks=${ticks}`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) return undefined;
        const j = (await res.json()) as {
            players: number; sockets: number; bots?: number;
            timing: { tickMs: { p50: number; mean: number; p99: number; max: number }; snapshotMs: { p50: number; p99: number }; lateMs: { p99: number }; bytesPerTick: { mean: number } };
        };
        lastStats = undefined;
        if (j.bots && !warnedBots) {
            warnedBots = true;
            console.log(`WARNING: the World has ${j.bots} bots of its own; start it with --var BOTS:0 for a load measurement.`);
        }
        const t = j.timing;
        const row: ServerRow = {
            tickP50: t.tickMs.p50, tickMean: t.tickMs.mean, tickP99: t.tickMs.p99, tickMax: t.tickMs.max,
            snapP50: t.snapshotMs.p50, snapP99: t.snapshotMs.p99,
            lateP99: t.lateMs.p99, kbPerTick: t.bytesPerTick.mean / 1024,
            players: j.players, sockets: j.sockets,
        };
        return row;
    } catch {
        return undefined;
    }
}

/** CPU seconds and RSS (MB) summed over --pid, from ps. */
function readProc(): { cpuS: number; rssMb: number } | undefined {
    if (!pids.length) return undefined;
    try {
        const out = execFileSync('ps', ['-o', 'cputime=,rss=', '-p', pids.join(',')], { encoding: 'utf8' });
        let cpuS = 0;
        let rssKb = 0;
        for (const line of out.trim().split('\n')) {
            const [cpu, rss] = line.trim().split(/\s+/);
            const parts = cpu.split(':').map(Number);
            cpuS += parts.reduce((acc, p) => acc * 60 + p, 0);
            rssKb += Number(rss);
        }
        return { cpuS, rssMb: rssKb / 1024 };
    } catch {
        return undefined;
    }
}

/**
 * Download one snapshot stream needs, MB/s, for `n` bots that each see `others` other ships per snapshot:
 * 15 snapshots a second of snapshotBytes(others) (Enter, Leave and Died are small beside them).
 */
function expectedMbps(n: number, others: number): number {
    return (n * (TICK_RATE / SNAPSHOT_EVERY) * snapshotBytes(Math.round(others))) / 1e6;
}

/** Ships a bot sees on average with `n` bots in the layout: the clump sees all; spread, those in a view-radius disc. */
function expectedOthers(n: number): number {
    if (layout === 'clumped') return n - 1;
    const r = VIEW_RADIUS + VIEW_LEAVE_MARGIN / 2;
    return Math.min(n - 1, ((n - 1) * Math.PI * r * r) / (GAME_SIZE * GAME_SIZE));
}

/** Which signs say the limit is us (our CPU, our link) rather than the World; '-' for none. */
function linkSignals(w: Window): string {
    let s = '';
    if (w.loopLagP99 > linkLagMs) s += 'L';
    // Falling behind could be the World too. With its stats (local), count it only while the World's own wake-ups are on time.
    const worldOk = !w.server || w.server.lateP99 < 50;
    if (w.behindMs > linkBehindMs && worldOk) s += 'B';
    if (linkMbps > 0 && w.mbIn * 8 > 0.8 * linkMbps) s += 'M';
    return s || '-';
}

let prevProc = readProc();
let prevCpu = process.cpuUsage();
let prevAt = performance.now();
let prevLate = 0;
let stepNow = 0;
const rows: Window[] = [];
const summaries: Array<{ step: number; w: Window }> = [];

function mergeWindows(ws: Window[]): Window {
    const intervals = ws.flatMap((w) => w.intervals);
    const sorted = sortedCopy(intervals);
    const avg = (pick: (w: Window) => number) => ws.reduce((a, w) => a + pick(w), 0) / ws.length;
    const servers = ws.map((w) => w.server).filter((s): s is ServerRow => !!s);
    const savg = (pick: (s: ServerRow) => number) => servers.reduce((a, s) => a + pick(s), 0) / Math.max(1, servers.length);
    const smax = (pick: (s: ServerRow) => number) => servers.reduce((a, s) => Math.max(a, pick(s)), 0);
    const last = ws[ws.length - 1];
    return {
        ...last,
        seconds: ws.reduce((a, w) => a + w.seconds, 0),
        tickHz: avg((w) => w.tickHz), snapPerSecPerBot: avg((w) => w.snapPerSecPerBot), othersPerSnap: avg((w) => w.othersPerSnap),
        intervals: [],
        snapP50: quantile(sorted, 0.5), snapP99: quantile(sorted, 0.99), snapMax: sorted.length ? sorted[sorted.length - 1] : 0,
        kbInPerSecPerBot: avg((w) => w.kbInPerSecPerBot), msgOutPerSecPerBot: avg((w) => w.msgOutPerSecPerBot),
        rttP50: avg((w) => w.rttP50), rttP95: avg((w) => w.rttP95),
        lateInputs: ws.reduce((a, w) => a + w.lateInputs, 0),
        reconnects: ws.reduce((a, w) => a + w.reconnects, 0),
        behindMs: avg((w) => w.behindMs), mbIn: avg((w) => w.mbIn), mbExpected: avg((w) => w.mbExpected),
        load1: Math.max(...ws.map((w) => w.load1)),
        link: [...new Set(ws.flatMap((w) => w.link.replace('-', '').split('')))].join('') || '-',
        loopLagP99: Math.max(...ws.map((w) => w.loopLagP99)), loadgenCpuPct: avg((w) => w.loadgenCpuPct),
        server: servers.length
            ? {
                tickP50: savg((s) => s.tickP50), tickMean: savg((s) => s.tickMean), tickP99: savg((s) => s.tickP99), tickMax: smax((s) => s.tickMax),
                snapP50: savg((s) => s.snapP50), snapP99: savg((s) => s.snapP99),
                lateP99: savg((s) => s.lateP99), kbPerTick: savg((s) => s.kbPerTick),
                players: last.server!.players, sockets: last.server!.sockets,
                cpuPct: servers.some((s) => s.cpuPct !== undefined) ? savg((s) => s.cpuPct ?? 0) : undefined,
                rssMb: last.server?.rssMb,
            }
            : undefined,
    };
}

async function closeWindow(): Promise<Window> {
    const now = performance.now();
    const seconds = (now - prevAt) / 1000;
    const live = bots.filter((b) => b.welcomed);
    const sorted = sortedCopy(windowIntervals);
    const rtts = sortedCopy(live.map((b) => b.session.clock.rttMs));
    let snaps = 0;
    let others = 0;
    let bytes = 0;
    let tickHzSum = 0;
    let tickHzN = 0;
    let late = 0;
    const behind = sortedCopy(live.map((b) => b.behindMs()).filter((v) => !Number.isNaN(v)));
    for (const b of live) {
        snaps += b.snapshots;
        others += b.others;
        bytes += b.bytesIn;
        if (b.lastTick > b.firstTick && b.lastTickAt > b.firstTickAt) {
            tickHzSum += ((b.lastTick - b.firstTick) * 1000) / (b.lastTickAt - b.firstTickAt);
            tickHzN++;
        }
        late += b.session.lateInputs;
        b.offsetSum = 0;
        b.offsetN = 0;
        b.snapshots = 0;
        b.others = 0;
        b.bytesIn = 0;
        b.firstTick = -1;
        b.lastSnapshotAt = 0;
    }
    const cpu = process.cpuUsage(prevCpu);
    const sentNow = totalSent;
    const w: Window = {
        at: now,
        seconds,
        step: stepNow,
        bots: bots.length,
        welcomed: live.length,
        tickHz: tickHzN ? tickHzSum / tickHzN : 0,
        snapPerSecPerBot: live.length ? snaps / live.length / seconds : 0,
        othersPerSnap: snaps ? others / snaps : 0,
        intervals: windowIntervals,
        snapP50: quantile(sorted, 0.5),
        snapP99: quantile(sorted, 0.99),
        snapMax: sorted.length ? sorted[sorted.length - 1] : 0,
        kbInPerSecPerBot: live.length ? bytes / live.length / seconds / 1024 : 0,
        msgOutPerSecPerBot: live.length ? (sentNow - prevSent) / live.length / seconds : 0,
        rttP50: quantile(rtts, 0.5),
        rttP95: quantile(rtts, 0.95),
        lateInputs: Math.max(0, late - prevLate),
        closed: [...closes.values()].reduce((a, n) => a + n, 0),
        reconnects: reconnects - prevReconnects,
        behindMs: quantile(behind, 0.5),
        mbIn: bytes / seconds / 1e6,
        mbExpected: expectedMbps(live.length, snaps ? others / snaps : 0),
        link: '-',
        load1: loadavg()[0],
        messagesTotal: sentNow,
        loopLagP99: loopLag.percentile(99) / 1e6,
        loadgenCpuPct: ((cpu.user + cpu.system) / 1000 / (seconds * 1000)) * 100,
    };
    const server = await fetchServer(Math.round(seconds * TICK_RATE));
    if (server) {
        const proc = readProc();
        if (proc && prevProc) {
            server.cpuPct = ((proc.cpuS - prevProc.cpuS) / seconds) * 100;
            server.rssMb = proc.rssMb;
        }
        prevProc = proc;
        w.server = server;
    }
    w.link = linkSignals(w);
    prevSent = sentNow;
    prevReconnects = reconnects;
    prevLate = late;
    prevCpu = process.cpuUsage();
    prevAt = now;
    windowIntervals = [];
    loopLag.reset();
    rows.push(w);
    return w;
}
let prevSent = 0;
let prevReconnects = 0;

// ---------------------------------------------------------------- output

const HEAD = [
    'step', 'bots', 'tick/s', 'snap/s', 'ships', 'int p50', 'int p99', 'int max', 'KB/s in', 'MB/s in', 'exp', 'behind ms', 'msg/s out', 'rtt p50', 'rtt p95', 'late', 'closed', 'recon',
    'srv tick p50', 'mean', 'p99', 'max', 'srv snap p99', 'wake p99', 'KB/tick', 'srv cpu%', 'rss MB', 'lg lag p99', 'lg cpu%', 'load1', 'link',
];
function cells(w: Window): string[] {
    const s = w.server;
    return [
        String(w.step), `${w.welcomed}/${w.bots}`, f(w.tickHz), f(w.snapPerSecPerBot), f(w.othersPerSnap, 0),
        f(w.snapP50, 0), f(w.snapP99, 0), f(w.snapMax, 0), f(w.kbInPerSecPerBot), f(w.mbIn, 2), f(w.mbExpected, 2), f(w.behindMs, 0), f(w.msgOutPerSecPerBot), f(w.rttP50, 0), f(w.rttP95, 0),
        String(w.lateInputs), String(w.closed), String(w.reconnects),
        s ? f(s.tickP50, 2) : '-', s ? f(s.tickMean, 2) : '-', s ? f(s.tickP99, 2) : '-', s ? f(s.tickMax, 2) : '-', s ? f(s.snapP99, 2) : '-', s ? f(s.lateP99, 1) : '-',
        s ? f(s.kbPerTick, 1) : '-', s?.cpuPct !== undefined ? f(s.cpuPct, 0) : '-', s?.rssMb !== undefined ? f(s.rssMb, 0) : '-',
        f(w.loopLagP99, 0), f(w.loadgenCpuPct, 0), f(w.load1, 1), w.link,
    ];
}
const pad = (c: string[]) => c.map((v, i) => v.padStart(Math.max(v.length, HEAD[i].length))).join(' | ');
const mdRow = (c: string[]) => `| ${c.join(' | ')} |`;
const mdHead = `${mdRow(HEAD)}\n${mdRow(HEAD.map(() => '---'))}`;

// ---------------------------------------------------------------- run

function describe(): string {
    return `url ${wsUrl.origin}${wsUrl.pathname}  layout ${layout}  input ${inputMode}  steps ${steps.join(',')}  hold ${stepSeconds}s  ` +
        `window ${windowS}s  frame ${frameHz} Hz  max-messages ${maxMessages}  cpus ${cpus().length}`;
}

/** The plan: what each step needs to download, so a link that can't carry the top steps can be told so before it starts. */
function plan(): string {
    const lines = ['Plan (estimates; download is what the bots receive, snapshots only):', '  bots  ships in view  download MB/s  Mbit/s   upload msgs/s'];
    for (const n of steps) {
        const others = expectedOthers(n);
        const mb = expectedMbps(n, others);
        const up = n * (inputMode === '30hz' ? TICK_RATE : 4);
        lines.push(`  ${String(n).padStart(4)}  ${f(others, 0).padStart(13)}  ${f(mb, 2).padStart(13)}  ${f(mb * 8, 1).padStart(6)}  ${String(up).padStart(14)}`);
    }
    return lines.join('\n');
}

let linkLimited: { bots: number; why: string } | undefined;
let linkStrikes = 0;

async function main(): Promise<void> {
    console.log(describe());
    console.log(plan());
    if (argv.has('estimate')) return;
    const perBotPerSec = inputMode === '30hz' ? TICK_RATE : 15;
    const worstMessages = steps.reduce((a, n) => a + n * perBotPerSec * (stepSeconds + n / connectRate), 0);
    console.log(
        `Billed by Cloudflare as ${(Math.min(maxMessages, worstMessages) / 20).toLocaleString('en')} requests at most ` +
        `(about $${((Math.min(maxMessages, worstMessages) / 20 / 1e6) * 0.15).toFixed(3)} at $0.15 per million), ` +
        `capped at ${maxMessages.toLocaleString('en')} messages.`,
    );
    if (!statsUrl) console.log('No stats route (not localhost): server columns are blank; read the client columns.');
    if (!local) console.log('NOTE: a deployed World caps sockets per IP (MAX_CONNECTIONS_PER_IP) and ships (MAX_PLAYERS); closes show in the "closed" column.');
    console.log(`\n${pad(HEAD)}`);

    const frameTimer = setInterval(() => {
        const now = performance.now();
        for (const b of bots) b.frame(now);
    }, 1000 / frameHz);

    let windowTimer: Promise<void> = Promise.resolve();
    const tickWindow = () => {
        windowTimer = windowTimer.then(async () => {
            const w = await closeWindow();
            console.log(pad(cells(w)));
            // Two windows in a row with a sign of our own saturation: stop here, and say it was us.
            linkStrikes = w.link === '-' || w.welcomed === 0 ? 0 : linkStrikes + 1;
            if (abortOnLink && linkStrikes >= 2 && !linkLimited) {
                const why = [...w.link].map((c) => ({ L: `event-loop lag p99 ${f(w.loopLagP99, 0)} ms`, B: `snapshots ${f(w.behindMs, 0)} ms behind wall time`, M: `download ${f(w.mbIn * 8, 1)} Mbit/s of ${linkMbps}` })[c]).join(', ');
                linkLimited = { bots: w.welcomed, why };
                capped = true;
            }
        });
    };
    const windowInterval = setInterval(tickWindow, windowS * 1000);

    let stepStartRows = 0;
    outer: for (const target of steps) {
        stepNow = target;
        // Ramp: open bots at connectRate until there are `target`.
        while (bots.length < target) {
            if (capped) break outer;
            const b = new Bot(indexBase + bots.length, onInterval);
            bots.push(b);
            b.connect();
            await sleep(1000 / connectRate);
        }
        // Hold. The summary uses the windows in the last half of the hold, after the clocks have settled.
        stepStartRows = rows.length;
        const holdUntil = performance.now() + stepSeconds * 1000;
        while (performance.now() < holdUntil) {
            if (capped) break outer;
            await sleep(200);
        }
        await windowTimer;
        const mine = rows.slice(stepStartRows).filter((w) => w.step === target);
        const used = mine.slice(Math.floor(mine.length / 2));
        if (used.length) summaries.push({ step: target, w: mergeWindows(used) });
        const next = steps[steps.indexOf(target) + 1];
        if (next) console.log(`\nNext step: ${next} bots, about ${f(expectedMbps(next, expectedOthers(next)), 2)} MB/s (${f(expectedMbps(next, expectedOthers(next)) * 8, 1)} Mbit/s) download.`);
    }

    clearInterval(frameTimer);
    clearInterval(windowInterval);
    await windowTimer;
    if (linkLimited) console.log(`\nLINK-LIMITED at ${linkLimited.bots} bots (${linkLimited.why}): our own link or CPU saturated first. This is not the World's ceiling.`);
    else if (capped) console.log(`\nSTOPPED: reached --max-messages ${maxMessages}.`);
    for (const b of bots) b.stop();
    await sleep(300);
    report();
}

function report(): void {
    const head = `\nStep summaries (second half of each hold; ${describe()})\n`;
    console.log(head);
    console.log(pad(HEAD));
    for (const s of summaries) console.log(pad(cells(s.w)));
    console.log(`\nClosed sockets: ${closes.size ? [...closes].map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}`);
    console.log(`Reconnects: ${reconnects}`);
    if (linkLimited) console.log(`LINK-LIMITED at ${linkLimited.bots} bots (${linkLimited.why})`);
    console.log(`TOTAL MESSAGES SENT: ${totalSent}${totalSent >= maxMessages ? ' (cap reached)' : ''}`);
    if (argv.has('json')) {
        const strip = (w: Window) => ({ ...w, intervals: undefined });
        writeFileSync(argv.get('json')!, JSON.stringify({
            options: { url: wsUrl.href, layout, inputMode, steps, stepSeconds, maxMessages, windowS },
            totalMessages: totalSent, capped, linkLimited, reconnects, closes: Object.fromEntries(closes),
            rows: rows.map(strip), summaries: summaries.map((s) => strip(s.w)),
        }, null, 1));
    }
    if (argv.has('md')) {
        const md = [
            `### Load test: ${layout}, ${inputMode} input`,
            '', `\`${describe()}\``, '',
            'Per step, over the second half of each hold:', '',
            mdHead, ...summaries.map((s) => mdRow(cells(s.w))), '',
            `Closed sockets: ${closes.size ? [...closes].map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}. Reconnects: ${reconnects}.`, '',
            ...(linkLimited ? [`**LINK-LIMITED at ${linkLimited.bots} bots (${linkLimited.why}). Not a ceiling.**`, ''] : []),
            `**Total messages sent: ${totalSent}**${totalSent >= maxMessages ? ' (cap reached, bots stopped)' : ''}`, '',
            '<details><summary>Every window</summary>', '', mdHead, ...rows.map((w) => mdRow(cells(w))), '', '</details>', '',
        ].join('\n');
        writeFileSync(argv.get('md')!, md);
    }
}

// A bad frame or a dropped socket must not end the run.
process.on('uncaughtException', (err) => console.error('load.ts: uncaught', err));
process.on('unhandledRejection', (err) => console.error('load.ts: unhandled', err));
process.on('SIGINT', () => {
    capped = true;
});
await main();
process.exit(0);
