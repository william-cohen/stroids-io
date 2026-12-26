/**
 * A measurement, not a test: how fair is the lock's grace period (#74)?
 *
 * The lock is the server's: on every snapshot tick it asks whether the target is inside the
 * shooter's 60° arc and within 600, with the server's positions at that tick. But the player
 * steers by their own ship at the *predicted* tick and other ships at the *interp* tick (100 to
 * 200 ms behind the newest snapshot, which is itself half a round trip old). This drives the real
 * client Sessions against the real World in virtual time (netsim.ts), records
 *   - the server's position of every ship on every tick, and
 *   - on every client frame, the shooter's drawn pose and each target's drawn pose,
 * and then replays the lock rule offline for several grace values, comparing the server's answer
 * at tick t with what the shooter's screen showed when its predicted tick was t.
 *
 * Since #88 the server tests ship targets its view lag back. It records the lag the server used at
 * each tick and the server's own lock, so section V replays both rules on the same runs: "before"
 * (targets where they are now) and "after" (where the screen drew them), and checks that the
 * offline replay of "after" agrees with the server's own lock. The pair does both too.
 *
 * Skipped unless MEASURE=1 (it takes minutes and asserts nothing). From worker/:
 *   MEASURE=1 npx vitest run test/lockfair.measure.test.ts
 * SEEDS=1,2 and SECONDS=120 make it shorter; LAGS=0,200 keeps only those jitter-30 networks;
 * ONLY=pair runs only the pair, ONLY=lock everything but.
 * It prints Markdown tables. A seed makes a run repeatable.
 */
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import {
    ANGLE_UNITS, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LOCK_ARC, LOCK_GRACE_TICKS, LOCK_RANGE, SNAPSHOT_EVERY, TICK_MS, TICK_RATE,
    inArc, inLockRange, noseCos,
} from '@stroids/shared';
import { startSim, type NetOptions, type SimClient } from './netsim';

const MEASURE = process.env.MEASURE === '1';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// ---------------------------------------------------------------- maths

const DEG = 180 / Math.PI;
const rad = (units: number) => (units * 2 * Math.PI) / ANGLE_UNITS;
const wrapPi = (a: number) => { a %= 2 * Math.PI; return a > Math.PI ? a - 2 * Math.PI : a < -Math.PI ? a + 2 * Math.PI : a; };
const ARC_DEG = (LOCK_ARC * 360) / ANGLE_UNITS;

interface Pt { x: number; y: number; angle: number }

/** Signed degrees off the nose (positive: clockwise on screen) and the distance. */
function offNose(s: Pt, tx: number, ty: number): { off: number; dist: number } {
    const dx = tx - s.x, dy = ty - s.y;
    return { off: wrapPi(Math.atan2(dy, dx) - rad(s.angle)) * DEG, dist: Math.hypot(dx, dy) };
}

/** The server's test, exactly: inArc and inLockRange from shared (angles are whole units). */
const lockIn = (s: Pt, tx: number, ty: number): boolean => {
    const n = { x: s.x, y: s.y, angle: Math.round(s.angle) };
    return inArc(n, tx, ty) && inLockRange(n, tx, ty);
};

function pct(sorted: number[], p: number): number {
    if (!sorted.length) return NaN;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
const sortNum = (a: number[]) => [...a].sort((x, y) => x - y);
const f1 = (n: number | undefined) => (n === undefined || Number.isNaN(n) ? '–' : n.toFixed(1));
const f2 = (n: number | undefined) => (n === undefined || Number.isNaN(n) ? '–' : n.toFixed(2));

// ---------------------------------------------------------------- recording

/**
 * Every ship's server state after every tick, from the tick it was first seen: also the view lag the
 * server tested its lock targets with (#88), and its lock (kind and start) as the server had it.
 */
interface Hist { t0: number; x: number[]; y: number[]; a: number[]; lag: number[]; lockKind: number[]; lockSince: number[] }
type HistMap = Map<number, Hist>;

function recordServer(world: unknown): HistMap {
    const hist: HistMap = new Map();
    const w = world as {
        step: (t: number) => void; players: Map<unknown, { id: number; ship: { x: number; y: number; angle: number } }>;
        combat: { history: { lagOf(p: unknown): number }; lockOf(p: unknown): { kind: number; since: number } };
    };
    const orig = w.step.bind(w);
    w.step = (t: number) => {
        orig(t);
        for (const p of w.players.values()) {
            let h = hist.get(p.id);
            if (!h) hist.set(p.id, h = { t0: t, x: [], y: [], a: [], lag: [], lockKind: [], lockSince: [] });
            if (h.t0 + h.x.length !== t) continue; // a gap: never in a netsim without stalls
            h.x.push(p.ship.x); h.y.push(p.ship.y); h.a.push(p.ship.angle);
            const lock = w.combat.lockOf(p);
            h.lag.push(w.combat.history.lagOf(p)); h.lockKind.push(lock.kind); h.lockSince.push(lock.since);
        }
    };
    return hist;
}

/** The server's ship at a whole tick. */
function srvTick(h: Hist, t: number): Pt | null {
    const i = t - h.t0;
    return i < 0 || i >= h.x.length ? null : { x: h.x[i], y: h.y[i], angle: h.a[i] };
}

/** The server's ship at a fractional tick (what the predicted pose of that tick would be), blended like the client does. */
function srvAt(h: Hist, tau: number): Pt | null {
    const t = Math.floor(tau);
    const a = srvTick(h, t), b = srvTick(h, t + 1);
    if (!a || !b) return null;
    const u = tau - t;
    const d = wrapPi(rad(b.angle) - rad(a.angle)) * (ANGLE_UNITS / (2 * Math.PI));
    return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, angle: a.angle + d * u };
}

/** What one shooter's screen showed, frame by frame, of one or more targets. */
interface Rec {
    shooterId: number;
    targetIds: number[];
    /** Predicted tick (fractional) at each frame. */
    tau: number[];
    own: Pt[];
    /** Per target: the drawn pose, or null while it isn't drawn (not yet, or gone, or dead). */
    drawn: (Pt | null)[][];
}

function hookFrame(c: SimClient, fn: (nowMs: number) => void): void {
    const s = c.session as unknown as { frame: (...a: unknown[]) => boolean };
    const orig = s.frame.bind(s);
    s.frame = (...a: unknown[]) => { const ok = orig(...a); if (ok) fn(a[0] as number); return ok; };
}

function recorder(c: SimClient, targets: SimClient[]): Rec {
    const rec: Rec = {
        shooterId: c.session.welcome!.you, targetIds: targets.map((t) => t.session.welcome!.you), tau: [], own: [],
        drawn: targets.map(() => []),
    };
    hookFrame(c, () => {
        rec.tau.push(c.session.clock.currentTick());
        rec.own.push({ x: c.pose.x, y: c.pose.y, angle: c.pose.angle });
        rec.targetIds.forEach((id, k) => {
            const tr = c.session.interp.get(id);
            rec.drawn[k].push(tr && tr.drawn && tr.pose.alive ? { x: tr.pose.x, y: tr.pose.y, angle: tr.pose.angle } : null);
        });
    });
    return rec;
}

// ---------------------------------------------------------------- the players

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The keys that turn `c`'s nose toward (px, py) from where it is, within a deadband of `deadDeg`. */
function turnKeys(c: SimClient, px: number, py: number, deadDeg: number): { keys: number; off: number; dist: number } {
    const { off, dist } = offNose(c.pose, px, py);
    return { keys: off > deadDeg ? INPUT_RIGHT : off < -deadDeg ? INPUT_LEFT : 0, off, dist };
}

/** Near a wall: steer to the middle at full thrust (the walls stop ships and a ship stuck on one is no test). */
function wallKeys(c: SimClient): number | null {
    const { x, y } = c.pose;
    const m = 1200;
    if (x > m && x < GAME_SIZE - m && y > m && y < GAME_SIZE - m) return null;
    const { keys, off } = turnKeys(c, GAME_SIZE / 2, GAME_SIZE / 2, 4);
    return keys | (Math.abs(off) < 70 ? INPUT_THRUST : 0);
}

/** Random keys changing every 300 to 900 ms, mostly thrusting (`wander` in netsim.ts), but turning back near a wall. */
function evasive(c: SimClient, seed: number): void {
    const random = rng(seed);
    let keys = 0;
    const next = () => {
        const turn = random();
        keys = (random() < 0.7 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
        setTimeout(next, 300 + random() * 600);
    };
    next();
    hookFrame(c, () => { c.bits = wallKeys(c) ?? keys; });
}

/** A target that circles at full thrust. */
function circler(c: SimClient): void {
    hookFrame(c, () => { c.bits = wallKeys(c) ?? (INPUT_THRUST | INPUT_LEFT); });
}

const REACTION_MS = 150;
const DEADBAND_DEG = 2;
const HOLD_NEAR = 400;

/**
 * A human-ish chaser: the nose is turned toward where the target was *drawn* REACTION_MS ago
 * (the target's picture is old, the shooter's own ship is felt at once), with a small deadband;
 * thrusts when farther than HOLD_NEAR and roughly facing it, so the range stays 300 to 500.
 * `aim` gives what it sees now: the point to aim at (a target's drawn pose, or the middle of two).
 */
function chaser(c: SimClient, aim: () => { x: number; y: number } | null, hold = HOLD_NEAR): void {
    const seen: { t: number; p: { x: number; y: number } | null }[] = [];
    hookFrame(c, (now) => {
        seen.push({ t: now, p: aim() });
        let old: { x: number; y: number } | null = null;
        while (seen.length > 1 && seen[1].t <= now - REACTION_MS) seen.shift();
        if (seen[0].t <= now - REACTION_MS) old = seen[0].p;
        const wall = wallKeys(c);
        if (!old) { c.bits = wall ?? INPUT_THRUST; return; }
        const { keys, off, dist } = turnKeys(c, old.x, old.y, DEADBAND_DEG);
        c.bits = keys | (dist > hold && Math.abs(off) < 80 ? INPUT_THRUST : 0);
    });
}

/**
 * Over a chaser: for 300 to 900 ms at a time, 40% of the time, break off and jink (random turn, mostly thrusting), as a
 * player in a dogfight does. Near a wall it turns back whatever it was doing.
 */
function jinker(c: SimClient, seed: number): void {
    const random = rng(seed);
    let until = 0, keys = 0, active = false;
    hookFrame(c, (now) => {
        if (now >= until) {
            until = now + 300 + random() * 600;
            active = random() < 0.4;
            const turn = random();
            keys = (random() < 0.8 ? INPUT_THRUST : 0) | (turn < 0.5 ? INPUT_LEFT : INPUT_RIGHT);
        }
        const wall = wallKeys(c);
        if (wall !== null) c.bits = wall;
        else if (active) c.bits = keys;
    });
}

const drawnOf = (c: SimClient, id: number) => () => {
    const tr = c.session.interp.get(id);
    return tr && tr.drawn && tr.pose.alive ? { x: tr.pose.x, y: tr.pose.y } : null;
};

// ---------------------------------------------------------------- scenarios

type Scenario = 'chase-wander' | 'chase-circle' | 'dogfight' | 'pair';
const WARMUP_S = 8;

interface RunResult { hist: HistMap; recs: Rec[]; tFrom: number; tTo: number; minutes: number; scenario: Scenario }

async function runScenario(scenario: Scenario, net: NetOptions, seed: number, seconds: number): Promise<RunResult> {
    // A fresh virtual clock for every run: the last run's frame timers and World loop would otherwise keep running.
    vi.useRealTimers(); vi.restoreAllMocks(); vi.useFakeTimers({ now: 1_766_448_000_000 });
    const sim = await startSim({ asteroids: 0 });
    const hist = recordServer(sim.world);
    const mk = (i: number) => sim.join({ ...net, seed: seed * 10 + i });
    const random = rng(seed * 977 + 13);
    const all: SimClient[] = [];
    const place = (c: SimClient, x: number, y: number) => { sim.place(c, x, y); };
    const recs: Rec[] = [];
    let attach: () => void;

    if (scenario === 'chase-wander' || scenario === 'chase-circle') {
        const shooter = mk(1), target = mk(2);
        all.push(shooter, target);
        await sim.run(600);
        place(shooter, 4600, 5000); place(target, 5000, 5000);
        attach = () => {
            recs.push(recorder(shooter, [target]));
            if (scenario === 'chase-wander') evasive(target, seed * 31 + 5); else circler(target);
            chaser(shooter, drawnOf(shooter, target.session.welcome!.you));
        };
    } else if (scenario === 'dogfight') {
        const a = mk(1), b = mk(2);
        all.push(a, b);
        await sim.run(600);
        place(a, 4800, 5000); place(b, 5200, 5000);
        attach = () => {
            recs.push(recorder(a, [b]), recorder(b, [a]));
            chaser(a, drawnOf(a, b.session.welcome!.you));
            chaser(b, drawnOf(b, a.session.welcome!.you));
            jinker(a, seed * 17 + 1); jinker(b, seed * 17 + 2);
        };
    } else {
        const shooter = mk(1), t1 = mk(2), t2 = mk(3);
        all.push(shooter, t1, t2);
        await sim.run(600);
        // A loose formation: the pair shares its keys, so the offset between them is kept (until a wall turns one).
        const gap = 60 + random() * 90;
        place(shooter, 4550, 5000); place(t1, 5000, 5000);
        place(t2, 5000, 5000 + gap);
        attach = () => {
            recs.push(recorder(shooter, [t1, t2]));
            // The leader wanders; the other keeps station beside it, steering by the leader's true pose (a scripted wingman, not
            // a player), so the pair stays 60 to 150 apart and never lags the leader by the network.
            evasive(t1, seed * 31 + 5);
            const side = random() < 0.5 ? 1 : -1;
            hookFrame(t2, () => {
                const a = rad(t1.pose.angle) + (side * Math.PI) / 2;
                const { keys, off, dist } = turnKeys(t2, t1.pose.x + Math.cos(a) * gap, t1.pose.y + Math.sin(a) * gap, 3);
                t2.bits = keys | (dist > 20 && Math.abs(off) < 90 ? INPUT_THRUST : 0);
            });
            const ids = [t1.session.welcome!.you, t2.session.welcome!.you];
            chaser(shooter, () => {
                const p = ids.map((id) => drawnOf(shooter, id)());
                if (p[0] && p[1]) return { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
                return p[0] ?? p[1];
            });
        };
    }
    // Everyone thrusts at once (spawn protection ends at the first thrust) and then flies as scripted.
    for (const c of all) c.bits = INPUT_THRUST;
    attach!();
    const start = Date.now();
    await sim.run(seconds * 1000);
    void start;
    const tickNow = (sim.stats().tick);
    const tFrom = Math.ceil(tickNow - (seconds - WARMUP_S) * TICK_RATE);
    return { hist, recs, tFrom, tTo: tickNow - 4, minutes: (seconds - WARMUP_S) / 60 * recs.length, scenario };
}

// ---------------------------------------------------------------- offline analysis

/** Index of the frame whose predicted tick is nearest `t`, or -1 when none within 0.6 ticks. */
function frameAt(rec: Rec, t: number): number {
    let lo = 0, hi = rec.tau.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rec.tau[mid] < t) lo = mid + 1; else hi = mid;
    }
    let best = -1, bd = 0.6;
    for (let i = Math.max(0, lo - 1); i <= Math.min(rec.tau.length - 1, lo + 1); i++) {
        const d = Math.abs(rec.tau[i] - t);
        if (d <= bd) { bd = d; best = i; }
    }
    return best;
}

/** Every snapshot tick in the window: where the server checks the lock. */
function checks(r: RunResult): number[] {
    const out: number[] = [];
    for (let t = r.tFrom + (r.tFrom % SNAPSHOT_EVERY); t <= r.tTo; t += SNAPSHOT_EVERY) out.push(t);
    return out;
}

interface Check {
    t: number;
    /** What the server has: in arc and range, per target. */
    srvIn: boolean[];
    /** What the shooter's screen showed when its predicted tick was t. null: no frame near t. */
    drawnIn: (boolean | null)[];
    srvCos: number[];
    drawnCos: number[];
}

/**
 * `rewind`: the server tests the target where it was that many ticks before (lag compensation); 0 is the
 * rule before #88. 'server': the view lag the server itself used at each check (#88, as it is now).
 */
function checkSeries(r: RunResult, rec: Rec, rewind: number | 'server' = 0): Check[] {
    const out: Check[] = [];
    const sh = r.hist.get(rec.shooterId)!;
    const th = rec.targetIds.map((id) => r.hist.get(id)!);
    for (const t of checks(r)) {
        const s = srvTick(sh, t);
        const back = rewind === 'server' ? sh.lag[t - sh.t0] : rewind;
        const ts = th.map((h) => srvTick(h, t - back));
        if (!s || ts.some((x) => !x)) continue;
        const fi = frameAt(rec, t);
        const srvIn = ts.map((x) => lockIn(s, x!.x, x!.y));
        const srvCos = ts.map((x) => noseCos({ ...s }, x!.x, x!.y));
        const drawnIn: (boolean | null)[] = [];
        const drawnCos: number[] = [];
        rec.targetIds.forEach((_, k) => {
            const d = fi < 0 ? null : rec.drawn[k][fi];
            drawnIn.push(fi < 0 ? null : d ? lockIn(rec.own[fi], d.x, d.y) : false);
            drawnCos.push(fi < 0 || !d ? -2 : noseCos({ ...rec.own[fi], angle: Math.round(rec.own[fi].angle) }, d.x, d.y));
        });
        out.push({ t, srvIn, drawnIn, srvCos, drawnCos });
    }
    return out;
}

/** Q1a: per frame, the error between the off-nose angle drawn and the server's at the same predicted tick (degrees). */
function angleErrors(r: RunResult, rec: Rec): number[] {
    const errs: number[] = [];
    const sh = r.hist.get(rec.shooterId)!;
    const th = r.hist.get(rec.targetIds[0])!;
    for (let i = 0; i < rec.tau.length; i++) {
        const tau = rec.tau[i];
        if (tau < r.tFrom || tau > r.tTo) continue;
        const d = rec.drawn[0][i];
        const s = srvAt(sh, tau), t = srvAt(th, tau);
        if (!d || !s || !t) continue;
        const sv = offNose(s, t.x, t.y);
        if (sv.dist > 900) continue; // far away, nobody is locking it
        const dr = offNose(rec.own[i], d.x, d.y);
        errs.push(Math.abs(wrapPi((dr.off - sv.off) / DEG)) * DEG);
    }
    return errs;
}

/** Q1b: runs where the server has the target out of arc or range and the drawn picture has it in, in ticks (2 per check). */
function mismatchRuns(cs: Check[]): number[] {
    const runs: number[] = [];
    let n = 0;
    for (const c of cs) {
        if (!c.srvIn[0] && c.drawnIn[0] === true) n++;
        else { if (n) runs.push(n * SNAPSHOT_EVERY); n = 0; }
    }
    if (n) runs.push(n * SNAPSHOT_EVERY);
    return runs;
}

interface Loss { lastSeen: number; lostAt: number; heldTicks: number; fair: boolean; outFrac: number }

/** How the grace counts time out: `gap` (lost `g` ticks after the target was last seen) or `bucket` (the server's: see Combat's `away`). */
type Rule = 'gap' | 'bucket';

/**
 * The lock rule for one target at grace `g`: kept while the server sees it in arc and range, lost once it has been
 * out for more than `g` ticks by `rule` (checked on snapshot ticks). Returns every loss and how many excursions
 * (out for at least one check, back before the loss) it forgave, with whether the screen showed them. A loss is
 * judged over the time since the grace last owed nothing (`lastSeen`: for the gap rule, the last sighting).
 */
function lockMachine(r: RunResult, rec: Rec, cs: Check[], g: number, rule: Rule = 'bucket'): { losses: Loss[]; forgiven: number; forgivenVisible: number } {
    const losses: Loss[] = [];
    let forgiven = 0, forgivenVisible = 0;
    let lock = false, since = 0, lastSeen = 0, outSince = -1, away = 0;
    for (const c of cs) {
        if (!lock) {
            if (c.srvIn[0]) { lock = true; since = c.t; lastSeen = c.t; away = 0; outSince = -1; }
            continue;
        }
        const seen = !!c.srvIn[0];
        away = rule === 'gap' ? (seen ? 0 : c.t - lastSeen) : seen ? Math.max(0, away - SNAPSHOT_EVERY) : away + SNAPSHOT_EVERY;
        if (seen) {
            if (outSince >= 0) {
                forgiven++;
                if (drawnOutRun(rec, outSince - SNAPSHOT_EVERY, c.t)) forgivenVisible++;
            }
            outSince = -1;
            if (away === 0) lastSeen = c.t;
        } else {
            if (outSince < 0) outSince = c.t;
            if (away > g) {
                losses.push({ lastSeen, lostAt: c.t, heldTicks: lastSeen - since, fair: drawnOutRun(rec, lastSeen, c.t), outFrac: drawnOutFraction(rec, lastSeen, c.t) });
                lock = false; outSince = -1;
            }
        }
    }
    void r;
    return { losses, forgiven, forgivenVisible };
}

/** Whether, between ticks a and b, the screen showed the target out of arc or range (or not drawn) for REACTION_MS or more unbroken. */
function drawnOutRun(rec: Rec, a: number, b: number): boolean {
    const need = (REACTION_MS / TICK_MS) - 0.5; // in ticks, frames are about half a tick apart
    let start = -1, last = -1;
    for (let i = frameAt(rec, a) < 0 ? 0 : frameAt(rec, a); i < rec.tau.length && rec.tau[i] <= b; i++) {
        if (rec.tau[i] < a) continue;
        const d = rec.drawn[0][i];
        const inn = d ? lockIn(rec.own[i], d.x, d.y) : false;
        if (!inn) {
            if (start < 0) start = rec.tau[i];
            last = rec.tau[i];
            if (last - start >= need) return true;
        } else start = -1;
    }
    return false;
}

/** The share of frames between ticks a and b on which the screen showed the target out of arc or range (or not drawn). */
function drawnOutFraction(rec: Rec, a: number, b: number): number {
    let n = 0, out = 0;
    for (let i = Math.max(0, frameAt(rec, a)); i < rec.tau.length && rec.tau[i] <= b; i++) {
        if (rec.tau[i] < a) continue;
        const d = rec.drawn[0][i];
        n++;
        if (!(d && lockIn(rec.own[i], d.x, d.y))) out++;
    }
    return n ? out / n : NaN;
}

// ---------------------------------------------------------------- view lag (#88)

/**
 * For each loss, how long after the target really left (the last check before the loss with it in arc and
 * range at the server's own positions, `truth`) the lock broke, in ticks: how late a dodge breaks it.
 */
function dodgeLate(losses: Loss[], truth: Check[]): number[] {
    const inAt = new Map(truth.map((c) => [c.t, c.srvIn[0]]));
    return losses.map((l) => {
        let t = l.lostAt;
        while (t > l.lostAt - 600 && inAt.get(t) !== true) t -= SNAPSHOT_EVERY;
        return l.lostAt - t;
    });
}

/**
 * The other half of "when, and only when": runs where the screen showed the target out of arc or range for longer
 * than the grace (plus a snapshot of slack for rounding) and the lock still held at the end of the run.
 */
function keptPastScreen(cs: Check[], g: number): number {
    let lock = false, away = 0, out = 0, kept = 0, counted = false;
    for (const c of cs) {
        if (!lock) {
            if (c.srvIn[0]) { lock = true; away = 0; }
            out = 0; counted = false;
            continue;
        }
        away = c.srvIn[0] ? Math.max(0, away - SNAPSHOT_EVERY) : away + SNAPSHOT_EVERY;
        if (away > g) { lock = false; out = 0; counted = false; continue; }
        if (c.drawnIn[0] === false) out += SNAPSHOT_EVERY; else { out = 0; counted = false; }
        if (out > g + SNAPSHOT_EVERY && !counted) { kept++; counted = true; }
    }
    return kept;
}

/** Checks where the offline bucket replay at the server's grace and the server's own lock disagree on held or not. */
function serverDisagrees(r: RunResult, rec: Rec, cs: Check[]): { n: number; differ: number } {
    const sh = r.hist.get(rec.shooterId)!;
    let lock = false, away = 0, n = 0, differ = 0;
    for (const c of cs) {
        if (!lock) { if (c.srvIn[0]) { lock = true; away = 0; } }
        else {
            away = c.srvIn[0] ? Math.max(0, away - SNAPSHOT_EVERY) : away + SNAPSHOT_EVERY;
            if (away > LOCK_GRACE_TICKS) lock = false;
            // Lost and found again on the same check, as the server does.
            if (!lock && c.srvIn[0]) { lock = true; away = 0; }
        }
        n++;
        if (lock !== (sh.lockKind[c.t - sh.t0] !== 0)) differ++;
    }
    return { n, differ };
}

// ---------------------------------------------------------------- the pair

interface Pick { hypN: number; hypDiffer: number; hypByGap: Map<string, [number, number]>; looseN: number; looseDiffer: number; acquisitions: number; contested: number; differ: number; contestedNoDrawn: number; byGap: Map<string, [number, number]>; lockedTicks: number; notSrvNearest: number; notDrawnNearest: number; wrongRuns: number[]; switches: number; allDiffer: number; all: number }

function pairPicks(r: RunResult, rec: Rec, cs: Check[], g: number): Pick {
    const p: Pick = { hypN: 0, hypDiffer: 0, hypByGap: new Map(), looseN: 0, looseDiffer: 0, acquisitions: 0, contested: 0, differ: 0, contestedNoDrawn: 0, byGap: new Map(), lockedTicks: 0, notSrvNearest: 0, notDrawnNearest: 0, wrongRuns: [], switches: 0, allDiffer: 0, all: 0 };
    const sh = r.hist.get(rec.shooterId)!;
    const th = rec.targetIds.map((id) => r.hist.get(id)!);
    let lock = -1, away = 0, wrong = 0;
    let lastHolder = -1;
    const nearest = (ins: (boolean | null)[], cos: number[]): number => {
        let b = -1;
        for (let k = 0; k < cos.length; k++) if (ins[k] && (b < 0 || cos[k] > cos[b])) b = k;
        return b;
    };
    const gapKey = (c: Check) => {
        const gap = Math.abs(Math.acos(Math.min(1, c.srvCos[0])) - Math.acos(Math.min(1, c.srvCos[1]))) * DEG;
        return gap < 2 ? '< 2°' : gap < 5 ? '2–5°' : gap < 10 ? '5–10°' : '≥ 10°';
    };
    const band = (c: Check, strict: boolean) => {
        const s = srvTick(sh, c.t)!, a = srvTick(th[0], c.t)!, b = srvTick(th[1], c.t)!;
        const sep = Math.hypot(a.x - b.x, a.y - b.y);
        const da = Math.hypot(a.x - s.x, a.y - s.y), db = Math.hypot(b.x - s.x, b.y - s.y);
        return strict ? sep >= 60 && sep <= 150 && da >= 300 && da <= 550 && db >= 300 && db <= 550
            : sep >= 40 && sep <= 200 && da <= LOCK_RANGE && db <= LOCK_RANGE;
    };
    for (const c of cs) {
        // If the lock were being acquired at this check: the server's pick against the screen's nearest-nose.
        if (c.srvIn[0] && c.srvIn[1]) {
            const srvPick = c.srvCos[0] > c.srvCos[1] ? 0 : 1;
            const dPick = c.drawnCos[0] === c.drawnCos[1] ? -1 : c.drawnCos[0] > c.drawnCos[1] ? 0 : 1;
            if (band(c, false)) { p.looseN++; if (dPick !== srvPick) p.looseDiffer++; }
            if (band(c, true)) {
                p.hypN++;
                const differs = dPick !== srvPick;
                if (differs) p.hypDiffer++;
                const e = p.hypByGap.get(gapKey(c)) ?? [0, 0];
                e[0]++; if (differs) e[1]++;
                p.hypByGap.set(gapKey(c), e);
            }
        }
        if (lock >= 0) {
            away = c.srvIn[lock] ? Math.max(0, away - SNAPSHOT_EVERY) : away + SNAPSHOT_EVERY;
            if (away > g) { lock = -1; if (wrong) p.wrongRuns.push(wrong * SNAPSHOT_EVERY); wrong = 0; }
        }
        if (lock < 0) {
            const k = nearest(c.srvIn, c.srvCos);
            if (k >= 0) {
                lock = k; away = 0; p.acquisitions++;
                if (lastHolder >= 0 && lastHolder !== k) p.switches++;
                lastHolder = k;
                // The shooter's screen at this moment: which target is nearest the nose (any), and among those in arc and range.
                const dAny = c.drawnCos[0] === c.drawnCos[1] ? -1 : c.drawnCos[0] > c.drawnCos[1] ? 0 : 1;
                const dIn = nearest(c.drawnIn, c.drawnCos);
                const s = srvTick(sh, c.t)!, a = srvTick(th[0], c.t)!, b = srvTick(th[1], c.t)!;
                const sep = Math.hypot(a.x - b.x, a.y - b.y);
                const da = Math.hypot(a.x - s.x, a.y - s.y), db = Math.hypot(b.x - s.x, b.y - s.y);
                const inBand = sep >= 60 && sep <= 150 && da >= 300 && da <= 550 && db >= 300 && db <= 550;
                if (inBand) {
                    p.all++;
                    if (dAny !== k) p.allDiffer++;
                    if (c.srvIn[0] && c.srvIn[1]) {
                        p.contested++;
                        if (dIn < 0) p.contestedNoDrawn++;
                        const differs = dAny !== k;
                        if (differs) p.differ++;
                        const gap = Math.abs(Math.acos(Math.min(1, c.srvCos[0])) - Math.acos(Math.min(1, c.srvCos[1]))) * DEG;
                        const key = gap < 2 ? '< 2°' : gap < 5 ? '2–5°' : gap < 10 ? '5–10°' : '≥ 10°';
                        const e = p.byGap.get(key) ?? [0, 0];
                        e[0]++; if (differs) e[1]++;
                        p.byGap.set(key, e);
                    }
                }
            }
        }
        if (lock >= 0 && c.srvIn[0] && c.srvIn[1]) {
            // Stickiness: both in arc, the lock holds one, which is nearest the nose on the server / on the screen?
            p.lockedTicks++;
            if (nearest(c.srvIn, c.srvCos) !== lock) p.notSrvNearest++;
            const dn = nearest(c.drawnIn, c.drawnCos);
            if (dn >= 0 && dn !== lock) { p.notDrawnNearest++; wrong++; } else if (wrong) { p.wrongRuns.push(wrong * SNAPSHOT_EVERY); wrong = 0; }
        }
    }
    if (wrong) p.wrongRuns.push(wrong * SNAPSHOT_EVERY);
    return p;
}

// ---------------------------------------------------------------- the run

const ALL_NETS: { name: string; net: NetOptions }[] = [
    { name: 'lag 0 / jitter 30', net: { lagMs: 0, jitterMs: 30 } },
    { name: 'lag 40 / jitter 30', net: { lagMs: 40, jitterMs: 30 } },
    { name: 'lag 100 / jitter 30', net: { lagMs: 100, jitterMs: 30 } },
    { name: 'lag 200 / jitter 30', net: { lagMs: 200, jitterMs: 30 } },
    { name: 'lag 300 / jitter 30', net: { lagMs: 300, jitterMs: 30 } },
    { name: 'lag 200 / jitter 60', net: { lagMs: 200, jitterMs: 60 } },
];
// LAGS=0,200 runs only the jitter-30 networks with those lags.
const ONLY_LAGS = process.env.LAGS?.split(',').map(Number);
const NETS = ALL_NETS.filter(({ net }) => !ONLY_LAGS || (net.jitterMs === 30 && ONLY_LAGS.includes(net.lagMs ?? 0)));
const SCENARIOS: Scenario[] = ['chase-wander', 'chase-circle', 'dogfight'];
const GRACES = [0, 6, 10, 14, 20, 30, 40];
/** For the view lag tables: is a smaller grace enough now? */
const VL_GRACES = [0, 2, 4, 6, 8, 10, 14];
const SEEDS = (process.env.SEEDS ?? '1,2,3,4,5').split(',').map(Number);
const SECONDS = Number(process.env.SECONDS ?? 300);

describe.skipIf(!MEASURE)('lock fairness (MEASURE=1)', () => {
    it('measures', { timeout: 3_600_000 }, async () => {
        const lines: string[] = [];
        const out = (s = '') => lines.push(s);
        const progress = (s: string) => process.stderr.write(`${s}\n`);

        // errs[net][scenario], runs, minutes; losses per net/scenario/grace.
        type Agg = { errs: number[]; runs: number[]; minutes: number; byGrace: Map<number, { lost: number; fair: number; unfair: number; unfairFull: number; forgiven: number; forgivenVisible: number; held: number[]; unfairOut: number[] }> };
        const agg = new Map<string, Agg>();
        const REWINDS = [0, 4, 8, 12, 16];
        const comp = new Map<string, Map<number, { lost: number; unfair: number; minutes: number }>>();
        // Unfair losses by rule, network and grace: the gap the PR first had against the bucket it has now.
        const RULES: Rule[] = ['gap', 'bucket'];
        const byRule = new Map<string, { lost: number; unfair: number; unfairFull: number; minutes: number }>();
        // Before #88 (rewind 0) against after (the server's own view lag), by network and grace.
        type VL = { lost: number; unfair: number; late: number[]; kept: number; minutes: number };
        const vl = new Map<string, VL>();
        const vlGet = (k: string) => { let e = vl.get(k); if (!e) vl.set(k, e = { lost: 0, unfair: 0, late: [], kept: 0, minutes: 0 }); return e; };
        const lagSeen = new Map<string, number[]>();
        const agree = new Map<string, { n: number; differ: number }>();
        const get = (net: string, sc: string): Agg => {
            const k = `${net}|${sc}`;
            let a = agg.get(k);
            if (!a) agg.set(k, a = { errs: [], runs: [], minutes: 0, byGrace: new Map(GRACES.map((g) => [g, { lost: 0, fair: 0, unfair: 0, unfairFull: 0, forgiven: 0, forgivenVisible: 0, held: [], unfairOut: [] }])) });
            return a;
        };

        for (const { name, net } of NETS) {
            for (const sc of process.env.ONLY === 'pair' ? [] : SCENARIOS) {
                for (const seed of SEEDS) {
                    const r = await runScenario(sc, net, seed, SECONDS);
                    const a = get(name, sc);
                    for (const rec of r.recs) {
                        const cs = checkSeries(r, rec);
                        a.errs.push(...angleErrors(r, rec));
                        a.runs.push(...mismatchRuns(cs));
                        for (const g of GRACES) {
                            const m = lockMachine(r, rec, cs, g);
                            const e = a.byGrace.get(g)!;
                            e.lost += m.losses.length;
                            for (const l of m.losses) {
                                if (l.fair) e.fair++; else { e.unfair++; e.unfairOut.push(l.outFrac); if (l.heldTicks >= 60) e.unfairFull++; }
                                e.held.push(l.lostAt - l.lastSeen);
                            }
                            e.forgiven += m.forgiven; e.forgivenVisible += m.forgivenVisible;
                        }
                    }
                    for (const rec of r.recs) {
                        const cs0 = checkSeries(r, rec);
                        const csV = checkSeries(r, rec, 'server');
                        const sh = r.hist.get(rec.shooterId)!;
                        const lags = lagSeen.get(name) ?? [];
                        for (const c of csV) lags.push(sh.lag[c.t - sh.t0]);
                        lagSeen.set(name, lags);
                        const ag = agree.get(name) ?? { n: 0, differ: 0 };
                        const d = serverDisagrees(r, rec, csV);
                        ag.n += d.n; ag.differ += d.differ;
                        agree.set(name, ag);
                        for (const [when, series] of [['before', cs0], ['after', csV]] as const) {
                            for (const g of VL_GRACES) {
                                const m = lockMachine(r, rec, series, g);
                                const e = vlGet(`${name}|${when}|${g}`);
                                e.lost += m.losses.length;
                                e.unfair += m.losses.filter((l) => !l.fair).length;
                                e.late.push(...dodgeLate(m.losses, cs0));
                                e.kept += keptPastScreen(series, g);
                                e.minutes += (SECONDS - WARMUP_S) / 60;
                            }
                        }
                    }
                    for (const rec of r.recs) {
                        const cs = checkSeries(r, rec);
                        for (const rule of RULES) for (const g of GRACES) {
                            const m = lockMachine(r, rec, cs, g, rule);
                            const key = `${name}|${rule}|${g}`;
                            const e = byRule.get(key) ?? { lost: 0, unfair: 0, unfairFull: 0, minutes: 0 };
                            e.lost += m.losses.length;
                            for (const l of m.losses) if (!l.fair) { e.unfair++; if (l.heldTicks >= 60) e.unfairFull++; }
                            e.minutes += (SECONDS - WARMUP_S) / 60;
                            byRule.set(key, e);
                        }
                    }
                    for (const rec of r.recs) {
                        for (const k of REWINDS) {
                            const m = lockMachine(r, rec, checkSeries(r, rec, k), LOCK_GRACE_TICKS);
                            let byK = comp.get(name);
                            if (!byK) comp.set(name, byK = new Map());
                            const e = byK.get(k) ?? { lost: 0, unfair: 0, minutes: 0 };
                            e.lost += m.losses.length; e.unfair += m.losses.filter((l) => !l.fair).length; e.minutes += (SECONDS - WARMUP_S) / 60;
                            byK.set(k, e);
                        }
                    }
                    a.minutes += r.minutes;
                    progress(`${name} ${sc} seed ${seed}: ${r.minutes.toFixed(1)} min`);
                }
            }
        }

        // ---- view lag (#88)
        out('## V. Testing targets where the screen drew them (#88): before (the server\'s positions now) against after (its view lag back)');
        out();
        out('All three scenarios pooled. Unfair: lost while the screen showed the target in arc and range. Kept past the screen: the screen showed it out for longer than the grace and the lock still held. Dodge late: from the last check the target was really in the arc (the server\'s positions now) to the loss.');
        out();
        out('| network | view lag used (ticks) p50 / max | server and replay agree (checks) | grace | unfair / 5 min, before → after | kept past the screen / 5 min, before → after | lost / 5 min, before → after | dodge late (ms) mean, before → after | p95, before → after |');
        out('|---|---|---|---:|---|---|---|---|---|');
        for (const { name } of NETS) {
            const lags = sortNum(lagSeen.get(name) ?? []);
            const ag = agree.get(name)!;
            for (const g of VL_GRACES) {
                const b = vl.get(`${name}|before|${g}`)!, a = vl.get(`${name}|after|${g}`)!;
                const per5 = (e: VL, n: number) => f2((n / e.minutes) * 5);
                const ms = (xs: number[], p?: number) => {
                    if (!xs.length) return '–';
                    const v = p === undefined ? xs.reduce((x, y) => x + y, 0) / xs.length : pct(sortNum(xs), p);
                    return f1(v * TICK_MS);
                };
                const head = g === VL_GRACES[0] ? `${name} | ${pct(lags, 50)} / ${lags[lags.length - 1]} | ${f2((1 - ag.differ / ag.n) * 100)}%` : ' | | ';
                out(`| ${head} | ${g} | ${per5(b, b.unfair)} → ${per5(a, a.unfair)} | ${per5(b, b.kept)} → ${per5(a, a.kept)} | ${per5(b, b.lost)} → ${per5(a, a.lost)} | ${ms(b.late)} → ${ms(a.late)} | ${ms(b.late, 95)} → ${ms(a.late, 95)} |`);
            }
        }
        out();

        // ---- the grace's rule
        out('## 0. Gap against leaky bucket: losses and unfair losses per 5 min of lock-holding pursuit, all scenarios');
        out();
        out('| network | grace (ticks) | gap: lost | gap: unfair | gap: unfair after full lock | bucket: lost | bucket: unfair | bucket: unfair after full lock |');
        out('|---|---:|---:|---:|---:|---:|---:|---:|');
        for (const { name } of NETS) for (const g of GRACES) {
            const cell = (rule: Rule) => {
                const e = byRule.get(`${name}|${rule}|${g}`)!;
                const per5 = (n: number) => f2((n / e.minutes) * 5);
                return `${per5(e.lost)} | ${per5(e.unfair)} | ${per5(e.unfairFull)}`;
            };
            out(`| ${name} | ${g} | ${cell('gap')} | ${cell('bucket')} |`);
        }
        out();

        // ---- Q1a
        out('## 1a. Off-nose angle error: drawn vs the server at the same predicted tick (degrees)');
        out();
        out('Per client frame while the server has the target within 900. p50/p95/p99/max.');
        out();
        out('| network | scenario | frames | p50 | p95 | p99 | max |');
        out('|---|---|---:|---:|---:|---:|---:|');
        for (const { name } of NETS) for (const sc of SCENARIOS) {
            const e = sortNum(get(name, sc).errs);
            out(`| ${name} | ${sc} | ${e.length} | ${f1(pct(e, 50))} | ${f1(pct(e, 95))} | ${f1(pct(e, 99))} | ${f1(e[e.length - 1])} |`);
        }

        // ---- Q1b
        out();
        out('## 1b. Runs where the server has the target out of arc-or-range and the screen has it in (ticks)');
        out();
        out('A run is consecutive snapshot-tick checks (2 ticks each). Per minute is per minute of chasing (dogfight counts each shooter).');
        out();
        out('| network | scenario | minutes | runs | per min | p50 | p95 | p99 | max | > 10 ticks per min |');
        out('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
        for (const { name } of NETS) for (const sc of SCENARIOS) {
            const a = get(name, sc);
            const e = sortNum(a.runs);
            out(`| ${name} | ${sc} | ${f1(a.minutes)} | ${e.length} | ${f2(e.length / a.minutes)} | ${f1(pct(e, 50))} | ${f1(pct(e, 95))} | ${f1(pct(e, 99))} | ${f1(e[e.length - 1])} | ${f2(e.filter((x) => x > 10).length / a.minutes)} |`);
        }

        // ---- grace
        const graceTable = (title: string, keys: string[]) => {
            out();
            out(`## ${title}`);
            out();
            out('Lost = the lock dropped (any lock, from its first tick). Fair = the screen also showed the target out of arc/range for 150 ms or more unbroken between the last tick the server saw it in and the loss. Unfair/5 min is the number to read. "Late" is how long after the target last was in the arc the lock is lost. "Forgiven" are excursions out that ended before the grace ran out; "visible" ones the screen showed for 150 ms or more.');
            out();
            out('| network | grace | lost / min | fair / min | unfair / min | unfair / 5 min | unfair, after ≥ 2 s held / 5 min | late (ms, mean) | forgiven / min | forgiven and visible / min | unfair: screen showed out (mean % of the window) |');
            out('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
            for (const { name } of NETS) {
                for (const g of GRACES) {
                    let lost = 0, fair = 0, unfair = 0, full = 0, fg = 0, fgv = 0, minutes = 0;
                    const held: number[] = [];
                    const uo: number[] = [];
                    for (const k of keys) {
                        const a = agg.get(`${name}|${k}`);
                        if (!a) continue;
                        const e = a.byGrace.get(g)!;
                        lost += e.lost; fair += e.fair; unfair += e.unfair; full += e.unfairFull; fg += e.forgiven; fgv += e.forgivenVisible; minutes += a.minutes;
                        held.push(...e.held);
                        uo.push(...e.unfairOut);
                    }
                    const late = held.length ? (held.reduce((x, y) => x + y, 0) / held.length) * TICK_MS : NaN;
                    out(`| ${name} | ${g} | ${f2(lost / minutes)} | ${f2(fair / minutes)} | ${f2(unfair / minutes)} | ${f2((unfair / minutes) * 5)} | ${f2((full / minutes) * 5)} | ${f1(late)} | ${f2(fg / minutes)} | ${f2(fgv / minutes)} | ${uo.length ? f1((uo.reduce((x, y) => x + y, 0) / uo.length) * 100) : '–'} |`);
                }
            }
        };
        graceTable('1c. Grace, all three scenarios pooled', SCENARIOS);
        for (const sc of SCENARIOS) graceTable(`1c. Grace, ${sc} only`, [sc]);

        // ---- lag compensation
        out();
        out('## 1d. Not asked for: the same rule with the target tested where it was R ticks ago (grace 10, all three scenarios pooled)');
        out();
        out('R = 0 is the plain rule. R > 0 is lag compensation: the server tests the shooter\'s nose now against the target\'s position R ticks earlier, to match the screen better.');
        out();
        out('| network | R (ticks) | lost / min | unfair / min | unfair / 5 min |');
        out('|---|---:|---:|---:|---:|');
        for (const [name, byK] of comp) for (const [k, e] of byK) {
            out(`| ${name} | ${k} | ${f2(e.lost / e.minutes)} | ${f2(e.unfair / e.minutes)} | ${f2((e.unfair / e.minutes) * 5)} |`);
        }

        // ---- Q2
        out();
        out('## 2. Two targets 60–150 apart, both 300–550 from the shooter');
        out();
        const PAIR_NETS = process.env.ONLY === 'lock' ? [] : NETS;
        const pairAgg = new Map<string, Pick[]>();
        for (const { name, net } of PAIR_NETS) {
            const before: Pick[] = [];
            const after: Pick[] = [];
            let minutes = 0;
            for (const seed of [...SEEDS, ...SEEDS.map((s) => s + 10)]) {
                const r = await runScenario('pair', net, seed, SECONDS);
                const rec = r.recs[0];
                before.push(pairPicks(r, rec, checkSeries(r, rec), LOCK_GRACE_TICKS));
                after.push(pairPicks(r, rec, checkSeries(r, rec, 'server'), LOCK_GRACE_TICKS));
                minutes += r.minutes;
                progress(`pair ${name} seed ${seed}`);
            }
            // Before #88 (the server's positions now) and after (its view lag back), on the same runs.
            for (const [when, picks] of [['before', before], ['after', after]] as const) {
                pairAgg.set(`${name} · ${when}`, picks);
                (picks as unknown as { minutes: number }).minutes = minutes;
            }
        }
        out('Pick if the lock were acquired at this snapshot tick: the server takes the target nearest the nose among those in arc and range; the screen\'s pick is the target nearest the nose in the shooter\'s drawn picture at the predicted tick equal to that server tick (in arc or not). Counted at every snapshot tick where both targets are in arc and range on the server. "Strict" is the brief\'s band (60 to 150 apart, both 300 to 550 away); "loose" is 40 to 200 apart, both within 600. "Real acquisitions" are the lock\'s own first acquisitions in the strict band (the lock is usually kept, so these are few).');
        out();
        out('| network | strict: ticks | strict: pick differs | % | loose: ticks | loose: pick differs | % | real acquisitions (any / strict and contested) | real: pick differs |');
        out('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
        for (const [name, ps] of pairAgg) {
            const s = (f: (p: Pick) => number) => ps.reduce((a, p) => a + f(p), 0);
            const n = s((p) => p.hypN), d = s((p) => p.hypDiffer), ln = s((p) => p.looseN), ld = s((p) => p.looseDiffer);
            out(`| ${name} | ${n} | ${d} | ${f1((d / n) * 100)} | ${ln} | ${ld} | ${f1((ld / ln) * 100)} | ${s((p) => p.acquisitions)} / ${s((p) => p.contested)} | ${s((p) => p.differ)} |`);
        }
        out();
        out('Strict band, the pick differs, by how far apart the two are in angle off the nose on the server:');
        out();
        out('| network | < 2° | 2–5° | 5–10° | ≥ 10° |');
        out('|---|---:|---:|---:|---:|');
        for (const [name, ps] of pairAgg) {
            const cell = (key: string) => {
                let n = 0, d = 0;
                for (const p of ps) { const e = p.hypByGap.get(key); if (e) { n += e[0]; d += e[1]; } }
                return n ? `${d}/${n} (${f1((d / n) * 100)}%)` : '–';
            };
            out(`| ${name} | ${cell('< 2°')} | ${cell('2–5°')} | ${cell('5–10°')} | ${cell('≥ 10°')} |`);
        }
        out();
        out('Stickiness, while the lock holds one ship and both are in arc and range on the server (checks):');
        out();
        out('| network | checks | the holder is not the server\'s nearest-nose | % | the holder is not the screen\'s nearest-nose | % | run of that (ticks) p50 / p95 / max | switches to the other ship per min |');
        out('|---|---:|---:|---:|---:|---:|---:|---:|');
        for (const [name, ps] of pairAgg) {
            const s = (f: (p: Pick) => number) => ps.reduce((a, p) => a + f(p), 0);
            const n = s((p) => p.lockedTicks), a = s((p) => p.notSrvNearest), b = s((p) => p.notDrawnNearest);
            const runs = sortNum(ps.flatMap((p) => p.wrongRuns));
            const minutes = (ps as unknown as { minutes: number }).minutes;
            out(`| ${name} | ${n} | ${a} | ${f1((a / n) * 100)} | ${b} | ${f1((b / n) * 100)} | ${f1(pct(runs, 50))} / ${f1(pct(runs, 95))} / ${f1(runs[runs.length - 1])} | ${f2(s((p) => p.switches) / minutes)} |`);
        }

        out();
        out(`Seeds ${SEEDS.join(', ')}, ${SECONDS} s per run (${WARMUP_S} s warm-up dropped); chaser reaction ${REACTION_MS} ms, deadband ${DEADBAND_DEG}°, arc ±${ARC_DEG.toFixed(1)}°, range ${LOCK_RANGE}.`);
        process.stdout.write(`\n${lines.join('\n')}\n`);
    });
});
