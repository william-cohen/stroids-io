// Bots for `wrangler dev`: each opens a WebSocket, says Hello and flies. Used to measure what
// one client's connection costs as the world fills up, and the start of Milestone 2's load test.
//
//   npm run dev --workspace worker            (in another terminal)
//   npx tsx scripts/bots.ts [--url ws://localhost:8787/ws] [--near 2] [--far 50] [--warm 12] [--measure 10]
//
// A *probe* joins and sits still (a tap of turn every 3 s keeps it from being kicked as idle),
// counting what it is sent. `--near` bots fly to the probe and
// hover around it; `--far` bots fly to the corners of the world and stay there. Phase 1 measures
// the probe with only the near bots; phase 2 adds the far bots and measures again. With interest
// management the two should match; without it, every far bot adds a ship to every snapshot.
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MsgType, TICK_MS,
    angleDelta, decodeSnapshot, decodeWelcome, encodeHello, encodeInput, messageType,
} from '@stroids/shared';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const url = args.get('url') ?? 'ws://localhost:8787/ws';
const near = Number(args.get('near') ?? 2);
const far = Number(args.get('far') ?? 50);
const warmS = Number(args.get('warm') ?? 12);
const measureS = Number(args.get('measure') ?? 10);

interface Bot {
    name: string;
    ws: WebSocket;
    x: number;
    y: number;
    angle: number;
    tick: number;
    tickAt: number;
    seq: number;
    /** Where to fly. */
    target: () => { x: number; y: number };
    got: { frames: number; bytes: number; snapshots: number; snapshotBytes: number; others: number; enters: number; leaves: number };
    stop(): void;
}

function bot(name: string, target: () => { x: number; y: number }, fly = true): Promise<Bot> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        const b: Bot = {
            name, ws, x: 0, y: 0, angle: 0, tick: 0, tickAt: 0, seq: 0, target,
            got: { frames: 0, bytes: 0, snapshots: 0, snapshotBytes: 0, others: 0, enters: 0, leaves: 0 },
            stop: () => { clearInterval(timer); ws.close(); },
        };
        let timer: ReturnType<typeof setInterval>;
        ws.onerror = () => reject(new Error(`cannot reach ${url}: is \`wrangler dev\` running?`));
        ws.onopen = () => ws.send(encodeHello(name));
        ws.onmessage = (e) => {
            const data = e.data as ArrayBuffer;
            b.got.frames++;
            b.got.bytes += data.byteLength;
            const type = messageType(data);
            if (type === MsgType.Welcome) {
                const w = decodeWelcome(data)!;
                b.tick = w.tick;
                b.tickAt = performance.now();
                timer = setInterval(() => step(b, fly), TICK_MS);
                resolve(b);
            } else if (type === MsgType.Snapshot) {
                const s = decodeSnapshot(data)!;
                b.x = s.you.x; b.y = s.you.y; b.angle = s.you.angle;
                b.tick = s.tick;
                b.tickAt = performance.now();
                b.got.snapshots++;
                b.got.snapshotBytes += data.byteLength;
                b.got.others += s.others.length;
            } else if (type === MsgType.Enter) b.got.enters++;
            else if (type === MsgType.Leave) b.got.leaves++;
        };
    });
}

/** Steer toward the target and send the next input, stamped a few ticks ahead of the server. */
function step(b: Bot, fly: boolean): void {
    if (b.ws.readyState !== WebSocket.OPEN) return;
    let bits = 0;
    if (fly) {
        const t = b.target();
        const want = Math.round((Math.atan2(t.y - b.y, t.x - b.x) / (2 * Math.PI)) * 4096);
        const turn = angleDelta(want, b.angle);
        if (turn > 60) bits |= INPUT_RIGHT;
        else if (turn < -60) bits |= INPUT_LEFT;
        if (Math.abs(turn) < 600) bits |= INPUT_THRUST;
    }
    const tick = Math.ceil(b.tick + (performance.now() - b.tickAt) / TICK_MS) + 3;
    // The probe sits still, but taps a turn for one tick every 3 s so the server never sees it as idle.
    if (!fly && tick % 90 === 0) bits = INPUT_RIGHT;
    b.ws.send(encodeInput(++b.seq, tick, bits));
}

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

/** What the probe was sent over `s` seconds, per second. */
async function measure(probe: Bot, s: number, label: string, ships: number) {
    const a = { ...probe.got };
    await sleep(s);
    const b = probe.got;
    const d = (k: keyof Bot['got']) => b[k] - a[k];
    const row = {
        phase: label,
        shipsInWorld: ships,
        snapshotsPerSec: +(d('snapshots') / s).toFixed(1),
        avgShipsPerSnapshot: +(d('others') / Math.max(1, d('snapshots'))).toFixed(2),
        bytesPerSnapshot: +(d('snapshotBytes') / Math.max(1, d('snapshots'))).toFixed(1),
        bytesPerSec: +(d('bytes') / s).toFixed(0),
        enters: d('enters'),
        leaves: d('leaves'),
    };
    console.log(JSON.stringify(row));
    return row;
}

const probe = await bot('probe', () => ({ x: 0, y: 0 }), false);
const all: Bot[] = [probe];
console.log(`probe joined; adding ${near} near bots`);
for (let i = 0; i < near; i++) all.push(await bot(`near${i}`, () => ({ x: probe.x, y: probe.y })));
await sleep(warmS);
const one = await measure(probe, measureS, `probe + ${near} near`, all.length);

console.log(`adding ${far} far bots`);
for (let i = 0; i < far; i++) {
    const corner = { x: 300 + (i % 10) * 60, y: 300 + Math.floor(i / 10) * 60 };
    all.push(await bot(`far${i}`, () => corner));
}
await sleep(warmS);
const two = await measure(probe, measureS, `probe + ${near} near + ${far} far`, all.length);

console.log('\n| Phase | Ships in world | Ships per snapshot | Bytes per snapshot | Bytes/s |\n| --- | --- | --- | --- | --- |');
for (const r of [one, two]) console.log(`| ${r.phase} | ${r.shipsInWorld} | ${r.avgShipsPerSnapshot} | ${r.bytesPerSnapshot} | ${r.bytesPerSec} |`);
for (const b of all) b.stop();
