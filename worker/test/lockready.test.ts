// READY against the server (#111): the lock is the charge, and a shot uses it up. The HUD only draws
// the lock (the server's alone), so after a shot it would show the lock still charged, READY, for a
// round trip, until the snapshot that has it starting again. HudFeed guesses instead: a press it
// shows as firing starts the ring again at once, and the server's word replaces the guess once a
// snapshot past that tick comes. Measured here on the real client against the real World: every
// frame's READY against what the server would do with a press then, at 0 to 300 ms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_FIRE_LASER, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LOCK_TICKS, LockKind, angleToRadians,
} from '@stroids/shared';
import { startSim, type SimClient } from './netsim';
import { HudFeed } from '../../client/src/game/HudFeed';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface Srv { lastBits: number; ship: { x: number; y: number; vx: number; vy: number; angle: number; alive: boolean; shielded: boolean } }
interface ServerLock { kind: number; since: number; seen: boolean; target: Srv | undefined }
interface Inside {
    players: Map<WebSocket, Srv>;
    combat: { locks: Map<Srv, ServerLock>; fire(...x: unknown[]): void; shoot(shooter: Srv, bolt: unknown, t: number, ...x: unknown[]): void };
}
interface Frame { tau: number; ready: boolean; progress: number | undefined }

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Two clients a (shooting) and b, in an empty sky; the server's view of a's laser, and a's HUD, every frame. */
async function duel(lagMs: number, seed: number) {
    const sim = await startSim({ asteroids: 0 });
    const a = sim.join({ lagMs, jitterMs: 30, seed: seed * 10 + 1 });
    const b = sim.join({ lagMs, jitterMs: 30, seed: seed * 10 + 2 });
    await sim.run(600);
    sim.place(a, 4700, 5000);
    sim.place(b, 5100, 5000);
    a.bits = b.bits = INPUT_THRUST; // ends spawn protection
    await sim.run(1500);
    a.bits = b.bits = 0;
    const w = sim.world as unknown as Inside;
    // Every bolt flies wide, so b lives on and the fight goes on.
    (w.combat as unknown as { random: () => number }).random = () => 0.99;
    const srvA = w.players.get(a.ws)!, srvB = w.players.get(b.ws)!;
    // Before a fires on tick t: whether a press on t fires (a complete lock, its target seen and shootable).
    const ready = new Map<number, boolean>();
    /** Why not, when not: the server's lock on a before it fires on t. */
    const why = new Map<number, string>();
    const sinceAt = new Map<number, number>();
    /** While set, the server judges a's target out of the cone whenever a holds Q: it refuses the shot. */
    const refuse = { on: false };
    const fire = w.combat.fire.bind(w.combat);
    w.combat.fire = (...x: unknown[]) => {
        const t = x[1] as number, l = w.combat.locks.get(srvA);
        if (refuse.on && l && srvA.lastBits & INPUT_FIRE_LASER) l.seen = false;
        ready.set(t, !!l && l.kind === LockKind.Ship && t - l.since >= LOCK_TICKS && l.seen && !!l.target?.ship.alive && !l.target.ship.shielded);
        sinceAt.set(t, l?.since ?? -1);
        why.set(t, !l || l.kind !== LockKind.Ship ? 'no lock' : t - l.since < LOCK_TICKS ? `held ${t - l.since}` : !l.seen ? 'not seen' : 'target');
        fire(...x);
    };
    const shots: number[] = [];
    const shoot = w.combat.shoot.bind(w.combat);
    w.combat.shoot = (shooter: Srv, bolt: unknown, t: number, ...x: unknown[]) => {
        if (shooter === srvA) shots.push(t);
        shoot(shooter, bolt, t, ...x);
    };
    const feed = new HudFeed(1280, 720, false, 'a');
    const view = { center: { x: 0, y: 0 }, scale: { x: 1 } };
    const frames: Frame[] = [];
    /** Called each frame before a's keys are read: the test's driver. */
    let drive: (f: Frame | undefined) => void = () => {};
    const session = a.session as unknown as { frame: (...x: unknown[]) => boolean };
    const frame = session.frame.bind(session);
    session.frame = (...x: unknown[]) => {
        drive(frames.at(-1));
        // As Game does: the keys this frame first, then the frame, then the HUD.
        x[2] = a.bits;
        feed.pressed(a.bits, x[0] as number);
        const ok = frame(...x);
        if (!ok) return ok;
        const tau = a.session.clock.currentTick();
        const hud = feed.update(a.session, a.pose, view, tau, x[0] as number, a.session.clock.rttMs);
        frames.push({ tau, ready: hud.laser.ready, progress: hud.lock?.progress });
        return ok;
    };
    return { sim, a, b, srvA, srvB, refuse, ready, why, sinceAt, shots, frames, feed, setDrive: (d: typeof drive) => { drive = d; } };
}

/** a's corrections: its own ship, as the server stepped it, differing from its prediction. */
const corrections = (c: SimClient) => c.session.predictor.corrections;

/** A chase with the nose weaving across the cone's edge, and Q pressed in bursts: every frame's READY against the server. */
async function measure(lagMs: number, seed: number, seconds: number) {
    const d = await duel(lagMs, seed);
    const { a, b, srvA, srvB } = d;
    const random = rng(seed);
    let weave = 0, weaveRate = 0.004, pressUntil = 0, nextPress = 0;
    d.setDrive(() => {
        const now = Date.now();
        weave += weaveRate * 16;
        if (random() < 0.01) weaveRate = (0.002 + random() * 0.006) * (random() < 0.5 ? -1 : 1);
        const o = srvB.ship;
        let off = Math.atan2(o.y - a.pose.y, o.x - a.pose.x) + Math.sin(weave) * (Math.PI / 4) - angleToRadians(a.pose.angle);
        off = Math.atan2(Math.sin(off), Math.cos(off));
        const far = Math.hypot(o.x - a.pose.x, o.y - a.pose.y) > 450;
        // Q: pressed for 0.1 to 0.6 s, then let go for 0.2 to 2 s.
        if (now >= nextPress) {
            pressUntil = now + 100 + random() * 500;
            nextPress = pressUntil + 200 + random() * 1800;
        }
        a.bits = (off > 0.03 ? INPUT_RIGHT : off < -0.03 ? INPUT_LEFT : 0) | (far && Math.abs(off) < 1.2 ? INPUT_THRUST : 0) | (now < pressUntil ? INPUT_FIRE_LASER : 0);
    });
    const wb = rng(seed * 31 + 7);
    const wanderB = () => {
        const turn = wb();
        const far = Math.hypot(srvB.ship.x - srvA.ship.x, srvB.ship.y - srvA.ship.y) > 500;
        b.bits = (!far && wb() < 0.6 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
        setTimeout(wanderB, 300 + wb() * 600);
    };
    wanderB();
    const c0 = corrections(a), cb0 = corrections(b), start = d.sim.stats().tick + 60;
    await d.sim.run(seconds * 1000);
    // A press this frame goes on the next tick stepped.
    const r = { frames: 0, locked: 0, unguessed: 0, shown: 0, wrong: 0, missed: 0, shots: d.shots.length, corrections: corrections(a) - c0 + corrections(b) - cb0, whys: {} as Record<string, number> };
    for (const f of d.frames) {
        const t = Math.floor(f.tau) + 1;
        const srv = d.ready.get(t);
        if (t < start || srv === undefined) continue;
        r.frames++;
        if (f.ready) r.shown++;
        if (f.progress !== undefined) r.locked++;
        if (f.ready && !srv) {
            r.wrong++;
            // Why the server wouldn't: a shot we didn't guess (its lock starts again on a shot of ours), or
            // the lock lost and begun again, or its target not seen, as the server judged it.
            const why = d.why.get(t) ?? '?', since = d.sinceAt.get(t)!;
            const k = why.startsWith('held') ? (d.shots.includes(since) ? 'shot unguessed' : 'lock begun again') : why;
            if (k === 'shot unguessed') r.unguessed++;
            r.whys[k] = (r.whys[k] ?? 0) + 1;
        }
        if (!f.ready && srv) r.missed++;
    }
    return r;
}

describe('READY against the server: the lock is the charge (#111)', () => {
    for (const lagMs of [0, 100, 200, 300]) {
        it(`at lag ${lagMs} jitter 30: READY shows only when a press would fire, and nobody's own ship is corrected`, async () => {
            const all: Awaited<ReturnType<typeof measure>>[] = [];
            for (const seed of [1, 2, 3, 4]) all.push(await measure(lagMs, seed, 60));
            const sum = (k: Exclude<keyof (typeof all)[number], 'whys'>) => all.reduce((n, x) => n + x[k], 0);
            console.log('wrong READY, the server then:', JSON.stringify(all.map((x) => x.whys)));
            const pct = (n: number, of: number) => `${n}/${of} (${((n / of) * 100).toFixed(2)}%)`;
            console.log(`lag ${lagMs}: ${sum('shots')} shots; of ${sum('locked')} frames with a lock, READY where a press would not fire ${pct(sum('wrong'), sum('locked'))}, of which a shot the HUD didn't guess ${sum('unguessed')}; `
                + `of ${sum('shown')} frames showing READY, wrong ${pct(sum('wrong'), sum('shown'))}; `
                + `of ${sum('frames')} frames, READY missing where a press would fire ${pct(sum('missed'), sum('frames'))}; own-ship corrections ${sum('corrections')}`);
            expect(sum('shots')).toBeGreaterThan(20);
            expect(sum('shown')).toBeGreaterThan(500);
            expect(sum('wrong') / sum('locked')).toBeLessThan(0.01);
            expect(sum('corrections')).toBe(0);
        }, 120_000);
    }
});

/** a and b held still, b dead ahead, a's lock complete; then one press of Q. */
async function onePress(seed: number) {
    const d = await duel(200, seed);
    const { sim } = d;
    const still = () => { sim.place(d.a, 4700, 5000); sim.place(d.b, 5100, 5000); d.srvA.ship.angle = 0; };
    still();
    await sim.run(3000);
    still();
    const at = d.frames.length;
    expect(d.frames.at(-1)!.ready).toBe(true);
    return { ...d, at };
}

/** The frames from `from`, as runs of READY and not: [ready, frames][] . */
function runs(frames: Frame[], from: number): Array<[boolean, number]> {
    const out: Array<[boolean, number]> = [];
    for (const f of frames.slice(from)) {
        if (out.length && out.at(-1)![0] === f.ready) out.at(-1)![1]++;
        else out.push([f.ready, 1]);
    }
    return out;
}

describe('the guess, at 200 ms (#111)', () => {
    it('a shot that goes: READY ends with the press, the ring starts again at once, and fills once, to READY 2 s on', async () => {
        const d = await onePress(1);
        d.a.bits = INPUT_FIRE_LASER;
        await d.sim.run(100);
        d.a.bits = 0;
        await d.sim.run(2500);
        expect(d.shots).toHaveLength(1);
        // Not READY from the press to the lock charging again; never back to READY early (no flicker).
        const r = runs(d.frames, d.at);
        expect(r.map((x) => x[0])).toEqual([false, true]);
        expect(r[0][1] / 60).toBeGreaterThan(1.8); // about 2 s of frames at 60 fps
        // The ring only fills, from the press (one drop, to the start), all the way to complete.
        const p = d.frames.slice(d.at).map((f) => f.progress!);
        expect(p[0]).toBeLessThan(0.05);
        for (let i = 1; i < p.length; i++) expect(p[i]).toBeGreaterThanOrEqual(p[i - 1]);
    }, 60_000);

    it('a shot the server refuses (its target out of the cone as it judged it): READY goes with the press, then comes back once, when the server says', async () => {
        const d = await onePress(2);
        d.refuse.on = true;
        d.a.bits = INPUT_FIRE_LASER;
        await d.sim.run(50);
        d.a.bits = 0;
        await d.sim.run(1500);
        // Refused: no shot. The HUD guessed one, then took the server's word: one drop and one return.
        const r = runs(d.frames, d.at);
        console.log(`refused: frames as [READY, frames]: ${JSON.stringify(r)}`);
        expect(d.shots).toHaveLength(0);
        expect(r.map((x) => x[0])).toEqual([false, true]);
        // Back within about a round trip and a snapshot (200 + 67 ms, 16 frames), not 2 s.
        expect(r[0][1]).toBeLessThan(30);
    }, 60_000);

    it('a shot the server refuses (its target died as Q went): the lock goes, once, with no READY in between', async () => {
        const d = await onePress(3);
        d.a.bits = INPUT_FIRE_LASER;
        d.srvB.ship.alive = false;
        await d.sim.run(100);
        d.a.bits = 0;
        await d.sim.run(1000);
        expect(d.shots).toHaveLength(0);
        const r = runs(d.frames, d.at);
        console.log(`target died: frames as [READY, frames]: ${JSON.stringify(r)}`);
        expect(r.map((x) => x[0])).toEqual([false]);
        // The ring: started again by the guess, then gone when the server's snapshot drops the lock.
        const p = d.frames.slice(d.at).map((f) => f.progress);
        expect(p[0]).toBeLessThan(0.05);
        expect(p.at(-1)).toBeUndefined();
    }, 60_000);
});
