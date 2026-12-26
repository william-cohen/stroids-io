import { describe, expect, it } from 'vitest';
import {
    INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, INTERP_DELAY_TICKS, NO_INPUT_LEAD, RESPAWN_TICKS, TICK_MS,
    copyShip, createShip, stepShip, type ShipState,
} from '@stroids/shared';
import { ServerClock } from '../net/ServerClock';
import { Interpolator } from './Interpolator';

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const at = (x: number, y: number, angle = 0, vx = 0, vy = 0): ShipState => ({ x, y, vx, vy, angle, thrusting: false, alive: true, respawnTick: 0, score: 0, grace: false, shielded: false, shieldLinger: 0, lasers: 1, thrusters: 0, missile: false, bubble: false, bubbleReadyTick: 0, rammed: -1 });

describe('Interpolator', () => {
    it('carries the bubble through a blend, so the other ship\'s bubble is drawn', () => {
        const i = new Interpolator();
        i.enter(3, 'Bo');
        i.add(3, 10, { ...at(0, 0), bubble: true, bubbleReadyTick: 0 });
        i.add(3, 12, { ...at(5, 0), bubble: true, bubbleReadyTick: 12 + 90 });
        i.update(11);
        expect(i.get(3)!.pose).toMatchObject({ bubble: true, bubbleReadyTick: 0 });
        i.update(12);
        expect(i.get(3)!.pose).toMatchObject({ bubble: true, bubbleReadyTick: 102 });
    });

    it('hits the snapshots exactly and blends between them', () => {
        const i = new Interpolator();
        i.enter(7, 'Ada');
        i.add(7, 10, at(0, 0, 0, 10, 0));
        i.add(7, 12, at(20, 0, 0, 10, 0));
        const t = i.get(7)!;
        i.update(10);
        expect([t.pose.x, t.drawn]).toEqual([0, true]);
        i.update(12);
        expect(t.pose.x).toBe(20);
        i.update(11);
        expect(t.pose.x).toBeCloseTo(10, 9); // constant velocity: Hermite is a straight line
        expect(i.held).toBe(0);
    });

    it('follows a curve the way the physics does, better than a straight line would', () => {
        // A circle: the middle of a 2-tick chord is ~0.85 units inside it; Hermite is within 0.01.
        const r = 171;
        const w = 0.1;
        const p = (t: number) => at(r * Math.cos(w * t), r * Math.sin(w * t), 0, -r * w * Math.sin(w * t), r * w * Math.cos(w * t));
        const i = new Interpolator();
        i.enter(1, 'c');
        i.add(1, 0, p(0));
        i.add(1, 2, p(2));
        i.update(1);
        const got = i.get(1)!.pose;
        expect(Math.hypot(got.x - p(1).x, got.y - p(1).y)).toBeLessThan(0.01);
        const chord = Math.hypot((p(0).x + p(2).x) / 2 - p(1).x, (p(0).y + p(2).y) / 2 - p(1).y);
        expect(chord).toBeGreaterThan(0.8);
    });

    it('turns the short way round the angle wrap', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 0, at(0, 0, 4000));
        i.add(1, 2, at(0, 0, 100));
        i.update(1);
        // 4000 -> 100 is +196 units through 4096/0, not -3900 back through 2048.
        expect(i.get(1)!.pose.angle).toBeCloseTo(4000 + 98, 9);
    });

    it('draws nothing before the first snapshot is reached, and holds (and counts) past the newest', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 10, at(5, 5));
        i.add(1, 12, at(7, 5));
        i.update(9);
        expect(i.get(1)!.drawn).toBe(false);
        i.update(13);
        expect(i.get(1)!.pose.x).toBe(7); // held, never extrapolated
        expect(i.held).toBe(1);
        i.update(12);
        expect(i.held).toBe(1);
    });

    it('ignores ships it was never introduced to, and duplicate or old snapshots', () => {
        const i = new Interpolator();
        i.add(9, 1, at(1, 1));
        expect(i.size).toBe(0);
        i.enter(1, 'a');
        i.add(1, 10, at(1, 1));
        i.add(1, 10, at(99, 99));
        i.add(1, 8, at(99, 99));
        i.update(10);
        expect(i.get(1)!.pose.x).toBe(1);
    });

    it('keeps a ship that left until the draw time passes its last snapshot, then removes it', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 10, at(0, 0, 0, 5, 0));
        i.add(1, 12, at(10, 0, 0, 5, 0));
        i.leave(1);
        i.update(11);
        expect(i.size).toBe(1);
        expect(i.get(1)!.pose.x).toBeCloseTo(5, 9);
        i.update(12);
        expect(i.size).toBe(0);
        expect(i.removed).toBe(1);
        expect(i.held).toBe(0); // a ship on its way out waiting for no more snapshots is not a starved one
    });

    it('re-entering starts the ship afresh, without gliding across the gap or blinking the old one out', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 8, at(0, 0, 0, 5, 0));
        i.add(1, 10, at(10, 0, 0, 5, 0));
        i.enter(1, 'a'); // left and came back (or respawned) between snapshots
        i.add(1, 40, at(900, 900));
        // The old ship plays out to its last snapshot while the new one waits for its first.
        i.update(9);
        const tracks = [...i.values()];
        expect(tracks).toHaveLength(2);
        expect(tracks.filter((t) => t.drawn).map((t) => t.pose.x)).toEqual([5]);
        expect(i.get(1)!.drawn).toBe(false);
        i.update(10);
        expect([...i.values()]).toHaveLength(1); // old one is gone at its last snapshot
        i.update(25);
        expect(i.get(1)!.drawn).toBe(false); // no gliding across the gap
        i.update(40);
        expect(i.get(1)!.pose.x).toBe(900);
        expect(i.held).toBe(0);
    });

    it('does not overshoot across a long gap between snapshots (a stall)', () => {
        // A ship sitting still with a stale velocity on its second snapshot: with the
        // cubic, tangents scaled by a 300-tick span would swing it ~hundreds of units.
        for (const gap of [10, 75, 300]) {
            const i = new Interpolator();
            i.enter(1, 'a');
            i.add(1, 100, at(500, 500, 0, 16, 0));
            i.add(1, 100 + gap, at(500, 500, 0, 16, 0));
            let worst = 0;
            for (let t = 100; t <= 100 + gap; t += 0.5) {
                i.update(t);
                worst = Math.max(worst, Math.hypot(i.get(1)!.pose.x - 500, i.get(1)!.pose.y - 500));
            }
            expect(worst).toBe(0);
        }
        // Normal 2-tick gaps still use the curve.
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 0, at(0, 0, 0, 10, 0));
        i.add(1, 4, at(40, 0, 0, 10, 0));
        i.update(2);
        expect(i.get(1)!.pose.x).toBeCloseTo(20, 9);
    });

    it('ignores a non-finite draw time instead of posing ships at NaN', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        i.add(1, 10, at(5, 5));
        i.update(10);
        for (const bad of [NaN, Infinity, -Infinity]) {
            i.update(bad);
            const t = i.get(1)!;
            expect([t.drawn, t.pose.x, t.pose.y]).toEqual([true, 5, 5]);
        }
        expect(i.size).toBe(1);
    });

    it('keeps only the newest KEEP snapshots', () => {
        const i = new Interpolator();
        i.enter(1, 'a');
        for (let t = 0; t < 100; t += 2) i.add(1, t, at(t, 0, 0, 1, 0));
        i.update(97);
        expect(i.get(1)!.pose.x).toBeCloseTo(97, 9);
        i.update(30); // long since dropped: nothing to draw from, not a crash
        expect(i.get(1)!.drawn).toBe(false);
    });
});

describe('Interpolator behind a jittery snapshot stream', () => {
    /**
     * A ship flies a scripted course under the real sim. Every second tick its state is
     * sent; each arrives after lag/2 ± jitter/2 (never reordering, like TCP). A 60 fps
     * renderer draws at the ServerClock's interp tick.
     */
    function run(lagMs: number, jitterMs: number, seed: number, seconds = 40) {
        const random = rng(seed);
        const truth = new Map<number, ShipState>();
        const ship = createShip(5000, 5000, 0);
        const arrivals: Array<{ at: number; tick: number; s: ShipState }> = [];
        let lastArrival = 0;
        const course = rng(seed + 1);
        let bits = 0;
        const totalTicks = seconds * 30;
        for (let t = 1; t <= totalTicks; t++) {
            if (t % 20 === 1) {
                const turn = course();
                bits = (course() < 0.7 ? INPUT_THRUST : 0) | (turn < 0.3 ? INPUT_LEFT : turn < 0.6 ? INPUT_RIGHT : 0);
            }
            stepShip(ship, bits);
            truth.set(t, copyShip(ship, createShip(0, 0)));
            if (t % 2 === 0) {
                const sent = t * TICK_MS;
                lastArrival = Math.max(lastArrival, sent + lagMs / 2 + (random() - 0.5) * jitterMs);
                arrivals.push({ at: lastArrival, tick: t, s: truth.get(t)! });
            }
        }
        const interp = new Interpolator();
        const clock = new ServerClock();
        interp.enter(1, 'other');
        let next = 0;
        const frames: Array<{ x: number; y: number; tick: number }> = [];
        let worst = 0;
        let held = 0;
        for (let now = 0; now < totalTicks * TICK_MS; now += 1000 / 60) {
            while (next < arrivals.length && arrivals[next].at <= now) {
                const a = arrivals[next++];
                interp.add(1, a.tick, a.s);
                clock.onSnapshot({ tick: a.tick, inputLead: NO_INPUT_LEAD, ackSeq: 0 }, 0, a.at);
            }
            if (!next) continue;
            const tick = clock.interpTick(now);
            interp.update(tick);
            const track = interp.get(1)!;
            if (!track.drawn) continue;
            frames.push({ x: track.pose.x, y: track.pose.y, tick });
            // Distance from where the ship really was at that tick.
            const t0 = Math.floor(tick);
            const a = truth.get(t0);
            const b = truth.get(t0 + 1);
            if (a && b && now > 2000) {
                const u = tick - t0;
                worst = Math.max(worst, Math.hypot(track.pose.x - (a.x + (b.x - a.x) * u), track.pose.y - (a.y + (b.y - a.y) * u)));
            }
            held = interp.held;
        }
        return { frames, worst, held, drawnFrames: frames.length };
    }

    for (const [lagMs, jitterMs] of [[0, 0], [150, 30], [300, 60]] as const) {
        it(`at lag ${lagMs} jitter ${jitterMs}: continuous, true to the path, never starved`, () => {
            const r = run(lagMs, jitterMs, 11);
            expect(r.drawnFrames).toBeGreaterThan(2000);
            // Ships move at most ~17.1 units a tick. Between frames the draw time advances
            // 0.5 ticks (+ a little as the stream offset settles): any jump bigger than
            // 1.5x that is a visible glitch.
            let maxStep = 0;
            for (let i = 1; i < r.frames.length; i++) {
                maxStep = Math.max(maxStep, Math.hypot(r.frames[i].x - r.frames[i - 1].x, r.frames[i].y - r.frames[i - 1].y));
            }
            expect(maxStep).toBeLessThan(17.2 * 0.5 * 1.5);
            // And what is drawn is where the ship was at that moment, to well under a pixel.
            expect(r.worst).toBeLessThan(1);
            // Inside the draw delay there is always a snapshot ahead: no extrapolation.
            expect(r.held).toBe(0);
        });
    }

    it(`holds ${INTERP_DELAY_TICKS} ticks behind the stream`, () => {
        const clock = new ServerClock();
        clock.onSnapshot({ tick: 100, inputLead: NO_INPUT_LEAD, ackSeq: 0 }, 0, 5000);
        // Just arrived: the stream is at tick 100, the draw time 3 ticks before it.
        expect(clock.interpTick(5000)).toBeCloseTo(100 - INTERP_DELAY_TICKS, 9);
        expect(clock.interpTick(5000 + 10 * TICK_MS)).toBeCloseTo(110 - INTERP_DELAY_TICKS, 9);
    });
});

describe('Interpolator: death and respawn', () => {
    const alive = (x: number, spawned: number): ShipState => ({ ...at(x, 0, 0, 10, 0), respawnTick: spawned });
    const dead = (x: number, diedAt: number): ShipState => ({ ...at(x, 0), alive: false, respawnTick: diedAt + RESPAWN_TICKS });

    it('is dead from the death tick, even between two snapshots', () => {
        const i = new Interpolator();
        i.enter(1, 'Ada');
        i.add(1, 10, alive(100, 0));
        i.add(1, 12, dead(115, 11));
        i.update(10.9);
        expect(i.get(1)!.pose.alive).toBe(true);
        i.update(11);
        expect(i.get(1)!.pose.alive).toBe(false);
        i.update(12);
        expect(i.get(1)!.pose.alive).toBe(false);
    });

    it('never blends a respawn across the map: the ship appears at its spawn point on its respawn tick', () => {
        const i = new Interpolator();
        i.enter(1, 'Ada');
        const r = 11 + RESPAWN_TICKS; // odd: between two snapshots
        i.add(1, r - 1, dead(100, 11));
        i.add(1, r + 1, alive(9000, r));
        i.update(r - 0.5);
        expect(i.get(1)!.pose).toMatchObject({ alive: false, x: 100 });
        i.update(r);
        expect(i.get(1)!.pose).toMatchObject({ alive: true, x: 9000 });
        i.update(r + 0.5);
        expect(i.get(1)!.pose).toMatchObject({ alive: true, x: 9000 });
    });

    it('a death and respawn both inside one gap is still not blended', () => {
        const i = new Interpolator();
        i.enter(1, 'Ada');
        i.add(1, 10, alive(100, 0));
        i.add(1, 200, alive(9000, 150));
        i.update(100);
        expect(i.get(1)!.pose.alive).toBe(false);
        i.update(150);
        expect(i.get(1)!.pose).toMatchObject({ alive: true, x: 9000 });
    });
});
