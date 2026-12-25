// The HUD's cone against the server's (#88). FIRE (the lock's target in the cone) and the bright
// cone (anything lockable in it) come from the real HudFeed on a netsim client; the server lets a
// bolt go only while its lock's `seen` is set, which it judges at each update with the target where
// the shooter's screen drew it. A hunter sweeps its nose back and forth across the cone's edge,
// far more often than anyone playing, and every frame is compared with the server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LOCK_RANGE, LockKind, angleToRadians, inArc, inLockRange } from '@stroids/shared';
import { startSim } from './netsim';
import { HudFeed } from '../../client/src/game/HudFeed';
import { MAX_TICK_MOVE } from '../src/History';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface Srv { ship: { x: number; y: number; angle: number; alive: boolean; shielded: boolean } }
interface ServerLock { kind: number; seen: boolean; target: unknown }
/** The server at one update: its lock on b and whether it saw b, and the rule before #88 (b where it is now). */
interface Judged { ship: boolean; seen: boolean; seenNow: boolean; edge: number }
interface Frame { tau: number; inCone: boolean | undefined; candidate: boolean; drawnNose: boolean | undefined }

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

async function run(lagMs: number, seed: number, seconds: number) {
    const sim = await startSim({ asteroids: 0 });
    const a = sim.join({ lagMs, jitterMs: 30, seed: seed * 10 + 1 });
    const b = sim.join({ lagMs, jitterMs: 30, seed: seed * 10 + 2 });
    await sim.run(600);
    sim.place(a, 4700, 5000);
    sim.place(b, 5100, 5000);
    a.bits = b.bits = INPUT_THRUST; // ends spawn protection
    await sim.run(1500);
    const w = sim.world as unknown as {
        players: Map<WebSocket, Srv>;
        combat: {
            locks: Map<unknown, ServerLock>; update(...x: unknown[]): void;
            history: { lagOf(p: unknown): number; at(p: unknown, back: number, t: number, out: { x: number; y: number }): void };
        };
    };
    const srvA = w.players.get(a.ws)!, srvB = w.players.get(b.ws)!;
    const bId = b.session.welcome!.you;

    const server = new Map<number, Judged>();
    const then = { x: 0, y: 0 };
    const update = w.combat.update.bind(w.combat);
    w.combat.update = (...x: unknown[]) => {
        update(...x);
        const t = x[2] as number, l = w.combat.locks.get(srvA), s = srvA.ship, o = srvB.ship;
        const ship = l?.kind === LockKind.Ship && l.target === srvB;
        // How far b, where the server tested it, was from the cone's edge: its sides or its far end.
        w.combat.history.at(srvB, w.combat.history.lagOf(srvA), t, then);
        let off = Math.atan2(then.y - s.y, then.x - s.x) - angleToRadians(s.angle);
        off = Math.abs(Math.atan2(Math.sin(off), Math.cos(off)));
        const d = Math.hypot(then.x - s.x, then.y - s.y);
        const edge = Math.min(off > Math.PI / 2 + Math.PI / 6 ? d : d * Math.sin(Math.abs(off - Math.PI / 6)), Math.abs(d - LOCK_RANGE));
        server.set(t, { ship, seen: ship && l!.seen, seenNow: o.alive && !o.shielded && inArc(s, o.x, o.y) && inLockRange(s, o.x, o.y), edge });
    };

    const feed = new HudFeed(1280, 720, false, 'hunter');
    const view = { center: { x: 0, y: 0 }, scale: { x: 1 } };
    const frames: Frame[] = [];
    const random = rng(seed);
    let weave = 0, weaveRate = 0.004;
    const session = a.session as unknown as { frame: (...x: unknown[]) => boolean };
    const frame = session.frame.bind(session);
    session.frame = (...x: unknown[]) => {
        const ok = frame(...x);
        if (!ok) return ok;
        const tau = a.session.clock.currentTick();
        const hud = feed.update(a.session, a.pose, view, tau, x[0] as number, a.session.clock.rttMs);
        const onB = hud.lock?.kind === 'ship' && hud.lock.id === bId;
        // The HUD as #89 had it, for comparison: the same, but from our nose as drawn (a fraction of a tick on).
        const tb = a.session.interp.get(bId), nose = { x: a.pose.x, y: a.pose.y, angle: Math.round(a.pose.angle) & 4095 };
        const drawnNose = onB && tb ? inArc(nose, tb.pose.x, tb.pose.y) && inLockRange(nose, tb.pose.x, tb.pose.y) : undefined;
        frames.push({ tau, inCone: onB ? hud.lock!.inCone : undefined, candidate: hud.candidate, drawnNose });

        // The driver: chase b (where the server has it; it only has to keep the fight going) with the
        // nose weaving up to 45 degrees either side, across the cone's 30 degree edge again and again.
        weave += weaveRate * 16;
        if (random() < 0.01) weaveRate = (0.002 + random() * 0.006) * (random() < 0.5 ? -1 : 1);
        const o = srvB.ship;
        let off = Math.atan2(o.y - a.pose.y, o.x - a.pose.x) + Math.sin(weave) * (Math.PI / 4) - angleToRadians(a.pose.angle);
        off = Math.atan2(Math.sin(off), Math.cos(off));
        const far = Math.hypot(o.x - a.pose.x, o.y - a.pose.y) > 450;
        a.bits = (off > 0.03 ? INPUT_RIGHT : off < -0.03 ? INPUT_LEFT : 0) | (far && Math.abs(off) < 1.2 ? INPUT_THRUST : 0);
        return ok;
    };
    // b wanders, coasting while far ahead so the hunter (no faster) keeps up.
    const wb = rng(seed * 31 + 7);
    const wanderB = () => {
        const turn = wb();
        const far = Math.hypot(srvB.ship.x - srvA.ship.x, srvB.ship.y - srvA.ship.y) > 500;
        b.bits = (!far && wb() < 0.6 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
        setTimeout(wanderB, 300 + wb() * 600);
    };
    wanderB();
    const start = sim.stats().tick + 60;
    await sim.run(seconds * 1000);

    // Each frame against the server's test that FIRE pressed then would get: it goes on tick t+1,
    // which fires on the latest update before it, the snapshot tick at or before t.
    const r = { frames: 0, differ: 0, before89: 0, before88: 0, cand: 0, candDiffer: 0, spells: [] as number[], edges: [] as number[] };
    let spell = 0;
    const endSpell = () => { if (spell) r.spells.push(spell); spell = 0; };
    for (const f of frames) {
        let u = Math.floor(f.tau);
        while (u >= start && !server.has(u)) u--;
        const judged = server.get(u);
        if (!judged || u < start) { endSpell(); continue; }
        // One target and no rocks: the server's "anything lockable in the cone" is a lock that saw b.
        r.cand++;
        if (f.candidate !== judged.seen) r.candDiffer++;
        if (f.inCone === undefined || !judged.ship) { endSpell(); continue; }
        r.frames++;
        if (f.drawnNose !== judged.seen) r.before89++;
        if (f.inCone !== judged.seenNow) r.before88++;
        if (f.inCone !== judged.seen) { r.differ++; r.edges.push(judged.edge); spell++; } else endSpell();
    }
    endSpell();
    return r;
}

describe('the HUD cone against the server (#88)', () => {
    for (const lagMs of [0, 200]) {
        it(`at lag ${lagMs} jitter 30: FIRE and the bright cone show what the server would let you shoot`, async () => {
            const all: Awaited<ReturnType<typeof run>>[] = [];
            for (const seed of [1, 2, 3]) all.push(await run(lagMs, seed, 40));
            const sum = (k: 'frames' | 'differ' | 'before89' | 'before88' | 'cand' | 'candDiffer') => all.reduce((n, x) => n + x[k], 0);
            const spells = all.flatMap((x) => x.spells);
            const edges = all.flatMap((x) => x.edges).sort((x, y) => x - y);
            const frames = sum('frames');
            const pct = (n: number, of: number) => `${n}/${of} (${((n / of) * 100).toFixed(1)}%)`;
            const ms = (n: number) => Math.round((n * 1000) / 60);
            console.log(`lag ${lagMs}: of ${frames} frames with a lock on b, FIRE differs from the server's test a press would get on ${pct(sum('differ'), frames)}, `
                + `in ${spells.length} spells, mean ${ms(spells.reduce((n, x) => n + x, 0) / spells.length)} ms, longest ${ms(Math.max(0, ...spells))} ms; `
                + `b then from the cone's edge: median ${edges[edges.length >> 1]?.toFixed(1)}, most ${edges.at(-1)?.toFixed(1)} units. `
                + `The HUD of #89 (each frame, our nose as drawn) ${pct(sum('before89'), frames)}; against the server before #88 (b where it is) ${pct(sum('before88'), frames)}. `
                + `Bright cone ${pct(sum('candDiffer'), sum('cand'))}.`);
            expect(frames).toBeGreaterThan(4000);
            expect(sum('differ') / frames).toBeLessThan(0.02);
            expect(sum('candDiffer') / sum('cand')).toBeLessThan(0.02);
            expect(sum('differ')).toBeLessThan(sum('before89') / 3);
            // Only at the edge. The HUD tests b where it is drawn when first tested in a snapshot tick: a tick's
            // flight from where the server tested it (this screen draws between ticks, the server takes whole
            // ticks of lag), two for a lock heard of at the end of the snapshot tick.
            expect(edges.at(-1) ?? 0).toBeLessThan(2 * MAX_TICK_MOVE);
        }, 120_000);
    }
});
