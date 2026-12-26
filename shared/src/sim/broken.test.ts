import { describe, expect, it } from 'vitest';
import { ASTEROID_SEED, GAME_SIZE, VIEW_RADIUS } from '../constants';
import {
    TORUS_SIZE, asteroidAt, asteroidsNear, breakRock, brokenRocks, makeField, makeNearIndex, rockBackTick, rockGone, rockTaken,
    type AsteroidField, type Point,
} from './asteroids';
import { mulberry32 } from './rng';

/** The rocks `asteroidsNear` reports around (x, y) at `tick`. */
function near(field: AsteroidField, tick: number, x: number, y: number, r: number): Set<number> {
    const got = new Set<number>();
    asteroidsNear(makeNearIndex(field), tick, x, y, r, (i) => got.add(i));
    return got;
}

/** A tick at which rock `i` is inside the walls, where a shot can break it. */
function insideAt(field: AsteroidField, i: number, from: number): number {
    const p: Point = { x: 0, y: 0 };
    for (let t = from; ; t++) {
        asteroidAt(field, i, t, p);
        if (p.x > 0 && p.x < GAME_SIZE && p.y > 0 && p.y < GAME_SIZE) return t;
    }
}

describe('a broken rock', () => {
    it('is gone from the tick it breaks until it is back, and found by asteroidsNear before and after', () => {
        const field = makeField(ASTEROID_SEED);
        const i = 7;
        const b = insideAt(field, i, 1000);
        const back = rockBackTick(field, i, b);
        expect(breakRock(field, i, b)).toBe(true);
        const p: Point = { x: 0, y: 0 };
        for (const t of [b - 1, b, b + 1, b + 0.5, back - 1, back - 0.25, back, back + 1]) {
            asteroidAt(field, i, t, p);
            const found = near(field, t, p.x, p.y, 1).has(i);
            expect(found, `tick ${t}`).toBe(!(t >= b && t < back));
            expect(rockGone(field, i, t)).toBe(t >= b && t < back);
        }
    });

    it('comes back only across the seam, a VIEW_RADIUS beyond the walls, for every rock in the field', () => {
        const field = makeField(ASTEROID_SEED);
        const rand = mulberry32(3);
        const p: Point = { x: 0, y: 0 };
        const q: Point = { x: 0, y: 0 };
        let shortest = Infinity;
        for (let i = 0; i < field.count; i++) {
            const b = insideAt(field, i, Math.floor(rand() * 1e6));
            const back = rockBackTick(field, i, b);
            shortest = Math.min(shortest, back - b);
            asteroidAt(field, i, back - 1, p);
            asteroidAt(field, i, back, q);
            // It jumped across the torus between those two ticks...
            expect(Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y))).toBeGreaterThan(TORUS_SIZE / 2);
            // ...so it reappears at the seam, outside anyone's view from inside the walls.
            const outside = Math.max(-q.x, q.x - GAME_SIZE, -q.y, q.y - GAME_SIZE);
            expect(outside).toBeGreaterThan(VIEW_RADIUS - field.maxSpeed - 1e-6);
            // And it never crossed before then: no tick-to-tick jump from the break until it is back.
            asteroidAt(field, i, b, p);
            for (let t = b + 1; t < back; t++) {
                asteroidAt(field, i, t, q);
                if (Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)) > TORUS_SIZE / 2) throw new Error(`rock ${i} crossed at ${t}, before ${back}`);
                p.x = q.x;
                p.y = q.y;
            }
        }
        // Breaking a rock inside the walls makes it gone for at least ~200 ticks (1,000 units at 4.5 a tick): see breakRock.
        expect(shortest).toBeGreaterThan(200);
    });

    it('can\'t break twice while gone or doomed, and can again once it is back', () => {
        const field = makeField(ASTEROID_SEED);
        const i = 12;
        const b = insideAt(field, i, 5000);
        expect(breakRock(field, i, b)).toBe(true);
        const back = field.backAt[i];
        // Decided at the fire tick, the break is in the future: still there now, but taken.
        expect(rockGone(field, i, b - 15)).toBe(false);
        expect(rockTaken(field, i, b - 15)).toBe(true);
        expect(breakRock(field, i, b + 5)).toBe(false);
        expect(breakRock(field, i, b - 5)).toBe(false);
        expect(breakRock(field, i, b)).toBe(true); // told twice: the same break
        expect(field.backAt[i]).toBe(back);
        const again = insideAt(field, i, back);
        expect(breakRock(field, i, again)).toBe(true);
        expect(rockGone(field, i, again)).toBe(true);
        expect(rockGone(field, i, b)).toBe(false); // only the latest break is kept
    });

    it('two fields told the same breaks, in any order, give the same field at every tick', () => {
        const a = makeField(ASTEROID_SEED);
        const c = makeField(ASTEROID_SEED);
        const breaks = [3, 40, 41, 99, 250].map((i) => ({ i, t: insideAt(a, i, 2000 + i) }));
        for (const { i, t } of breaks) breakRock(a, i, t);
        // The newcomer's list after Welcome, late and backwards.
        for (const { index, tick } of brokenRocks(a, 2000).reverse()) breakRock(c, index, tick);
        expect(brokenRocks(c, 2000)).toEqual(brokenRocks(a, 2000));
        for (let t = 2000; t < 4000; t += 7) {
            for (const x of [1000, 5000, 9000]) for (const y of [1000, 5000, 9000]) {
                expect(near(c, t, x, y, 3000)).toEqual(near(a, t, x, y, 3000));
            }
        }
    });

    it('changes nothing while none is broken: the field reports the same rocks as before breaks existed', () => {
        const field = makeField(ASTEROID_SEED);
        expect(field.breaks).toBe(0);
        expect(brokenRocks(field, 0)).toEqual([]);
        const all = near(field, 1234, 5000, 5000, 5900);
        expect(all.size).toBeGreaterThan(field.count / 2);
    });
});
