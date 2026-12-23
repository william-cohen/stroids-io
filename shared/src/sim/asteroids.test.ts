import { describe, expect, it } from 'vitest';
import { ASTEROID_COUNT, ASTEROID_SEED, GAME_SIZE, TICK_RATE, VIEW_RADIUS } from '../constants';
import { asteroidAt, asteroidsNear, makeField, makeNearIndex, MAX_NEAR_RADIUS, TORUS_SIZE, wrapTorus } from './asteroids';
import type { Point } from './asteroids';
import { mix32, mulberry32 } from './rng';

describe('rng', () => {
    it('mulberry32 gives the published sequence for seed 0', () => {
        const rand = mulberry32(0);
        expect([rand(), rand(), rand()]).toEqual([0.26642920868471265, 0.0003297457005828619, 0.2232720274478197]);
    });

    it('mix32 is stable and sensitive to both arguments', () => {
        expect(mix32(1, 2)).toBe(mix32(1, 2));
        expect(mix32(1, 2)).not.toBe(mix32(2, 1));
        expect(mix32(1, 2)).not.toBe(mix32(1, 3));
    });
});

describe('wrapTorus', () => {
    it('stays inside [0, TORUS_SIZE) for awkward inputs', () => {
        const awkward = [0, -0, 1e-300, -1e-300, TORUS_SIZE, -TORUS_SIZE, 2 * TORUS_SIZE, -2 * TORUS_SIZE];
        for (const base of [0, 1, 1e6, 1e9, 4e9]) {
            awkward.push(base * TORUS_SIZE, base * TORUS_SIZE - 1e-9, base * TORUS_SIZE + 1e-9, -base * TORUS_SIZE - 1e-9);
        }
        const rand = mulberry32(7);
        for (let i = 0; i < 20000; i++) awkward.push((rand() - 0.5) * 1e10);
        for (const v of awkward) {
            const w = wrapTorus(v);
            expect(w).toBeGreaterThanOrEqual(0);
            expect(w).toBeLessThan(TORUS_SIZE);
        }
    });

    it('leaves values that are already inside alone', () => {
        expect(wrapTorus(0)).toBe(0);
        expect(wrapTorus(1234.5)).toBe(1234.5);
        expect(wrapTorus(TORUS_SIZE + 5)).toBe(5);
        expect(wrapTorus(-5)).toBe(TORUS_SIZE - 5);
    });
});

describe('the field', () => {
    const field = makeField(ASTEROID_SEED);
    const out: Point = { x: 0, y: 0 };

    it('has ASTEROID_COUNT asteroids with the 2019 sizes and speeds', () => {
        expect(field.count).toBe(ASTEROID_COUNT);
        const sizes = { 10: 0, 15: 0, 25: 0 } as Record<number, number>;
        for (let i = 0; i < field.count; i++) {
            const size = (i % 3) + 1;
            expect(field.radius[i]).toBe([0, 10, 15, 25][size]);
            sizes[field.radius[i]]++;
            // Java: 30 * (6 - 1.5 * size) units per second. 135, 90, 45.
            const perSecond = Math.hypot(field.vx[i], field.vy[i]) * TICK_RATE;
            expect(perSecond).toBeCloseTo([0, 135, 90, 45][size], 9);
            expect(Math.abs(field.spin[i])).toBeLessThanOrEqual(0.05);
        }
        expect(sizes[10]).toBeGreaterThan(160);
        expect(sizes[25]).toBeGreaterThan(160);
    });

    it('gives the same asteroid for the same seed and index, whatever the count', () => {
        const small = makeField(ASTEROID_SEED, 10);
        const a: Point = { x: 0, y: 0 };
        const b: Point = { x: 0, y: 0 };
        for (let i = 0; i < 10; i++) {
            asteroidAt(small, i, 12345, a);
            asteroidAt(field, i, 12345, b);
            expect(a).toEqual(b);
        }
        expect(makeField(ASTEROID_SEED + 1).startX[0]).not.toBe(field.startX[0]);
    });

    // Golden values: if this fails the field changed, and every client and server that
    // disagrees about the version now disagrees about where the rocks are.
    it('matches the golden positions at ticks 0, 1, 10 and 1e6', () => {
        const golden: Array<[tick: number, i: number, x: number, y: number]> = [
            [0, 0, 7983.8793175294995, 701.984322629869],
            [0, 1, 6713.764182291925, 9690.250133164227],
            [0, 2, 5985.00960227102, 935.9980178996921],
            [0, 499, 5852.952290326357, 235.3183040395379],
            [1, 0, 7980.842294276854, 705.3049385008915],
            [1, 1, 6714.373691182046, 9687.312702499026],
            [1, 2, 5983.948434885361, 937.0581706149239],
            [1, 499, 5855.696611451209, 236.5302040204317],
            [10, 0, 7953.509085003036, 735.1904813400927],
            [10, 1, 6719.859271193139, 9660.875826512218],
            [10, 2, 5974.39792841443, 946.5995450520111],
            [10, 499, 5880.395501574878, 247.43730384847572],
            [1000000, 0, 6960.6266712248325, 9317.855345000979],
            [1000000, 1, 4222.654303626972, 259.58493218617514],
            [1000000, 2, 817.6239432357252, 5088.713249798631],
            [1000000, 499, 2174.07714245189, 135.2991978279315],
        ];
        for (const [tick, i, x, y] of golden) {
            asteroidAt(field, i, tick, out);
            expect([tick, i, out.x, out.y]).toEqual([tick, i, x, y]);
        }
    });

    it('stays inside the torus, off the walls by at least the view radius, for any tick', () => {
        for (const tick of [0, 1, 777, 1e6, 9.2e8, 2 ** 31, -1000, -1e8, 123456.789]) {
            for (let i = 0; i < field.count; i++) {
                asteroidAt(field, i, tick, out);
                expect(out.x).toBeGreaterThanOrEqual(-VIEW_RADIUS);
                expect(out.x).toBeLessThan(GAME_SIZE + VIEW_RADIUS);
                expect(out.y).toBeGreaterThanOrEqual(-VIEW_RADIUS);
                expect(out.y).toBeLessThan(GAME_SIZE + VIEW_RADIUS);
            }
        }
    });

    it('moves in straight lines at constant speed between wraps', () => {
        const a: Point = { x: 0, y: 0 };
        const b: Point = { x: 0, y: 0 };
        // Asteroid 0 starts at torus (8983, 1701), nowhere near a seam for the next few ticks.
        asteroidAt(field, 0, 100, a);
        asteroidAt(field, 0, 101, b);
        expect(b.x - a.x).toBeCloseTo(field.vx[0], 9);
        expect(b.y - a.y).toBeCloseTo(field.vy[0], 9);
    });
});

/** Independent reference for `asteroidsNear`: try the nine copies of every asteroid. */
function bruteForce(field: ReturnType<typeof makeField>, tick: number, x: number, y: number, r: number): number[] {
    const hits: number[] = [];
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < field.count; i++) {
        asteroidAt(field, i, tick, p);
        let hit = false;
        for (const sx of [-TORUS_SIZE, 0, TORUS_SIZE]) {
            for (const sy of [-TORUS_SIZE, 0, TORUS_SIZE]) {
                const dx = p.x + sx - x;
                const dy = p.y + sy - y;
                const reach = r + field.radius[i];
                if (dx * dx + dy * dy <= reach * reach) hit = true;
            }
        }
        if (hit) hits.push(i);
    }
    return hits;
}

describe('asteroidsNear', () => {
    const field = makeField(ASTEROID_SEED);
    const index = makeNearIndex(field);

    function near(tick: number, x: number, y: number, r: number): Array<[number, number, number]> {
        const found: Array<[number, number, number]> = [];
        asteroidsNear(index, tick, x, y, r, (i, px, py) => found.push([i, px, py]));
        return found;
    }

    it('matches a brute-force scan for 3000 random queries, jumping around in time', () => {
        const rand = mulberry32(99);
        let total = 0;
        for (let q = 0; q < 3000; q++) {
            // Mix of tick patterns: far apart, slowly advancing, and going backwards (a replay).
            const tick = q % 3 === 0 ? Math.floor(rand() * 2e9) : q % 3 === 1 ? 5e8 + q : 5e8 + q - 40 + rand() * 80;
            // Includes points a little outside the walls, and every radius from "a ship" to "a screen".
            const x = -200 + rand() * (GAME_SIZE + 400);
            const y = -200 + rand() * (GAME_SIZE + 400);
            const r = q % 2 === 0 ? rand() * 60 : rand() * VIEW_RADIUS;
            const found = near(tick, x, y, r);
            const ids = found.map(([i]) => i);
            expect(new Set(ids).size).toBe(ids.length); // no duplicates
            expect(ids.slice().sort((a, b) => a - b)).toEqual(bruteForce(field, tick, x, y, r));
            total += ids.length;
        }
        expect(total).toBeGreaterThan(5000); // the test actually exercised hits
    });

    it('matches brute force right up to MAX_NEAR_RADIUS', () => {
        const rand = mulberry32(11);
        for (const r of [0, 1, 500, 2999, 5000, MAX_NEAR_RADIUS]) {
            for (let q = 0; q < 40; q++) {
                const x = rand() * GAME_SIZE;
                const y = rand() * GAME_SIZE;
                const tick = Math.floor(rand() * 1e9);
                const ids: number[] = [];
                asteroidsNear(index, tick, x, y, r, (i) => ids.push(i));
                expect(ids.sort((a, b) => a - b)).toEqual(bruteForce(field, tick, x, y, r));
            }
        }
    });

    it('throws on a NaN or infinite tick, position or radius, and on a radius out of range', () => {
        const bad: Array<[number, number, number, number]> = [
            [NaN, 0, 0, 10], [0, NaN, 0, 10], [0, 0, NaN, 10], [0, 0, 0, NaN],
            [Infinity, 0, 0, 10], [0, -Infinity, 0, 10], [0, 0, 0, Infinity],
            [0, 0, 0, -1], [0, 0, 0, MAX_NEAR_RADIUS + 1],
        ];
        for (const [tick, x, y, r] of bad) {
            expect(() => asteroidsNear(index, tick, x, y, r, () => {})).toThrow(RangeError);
        }
        expect(() => asteroidsNear(index, 0, 0, 0, MAX_NEAR_RADIUS, () => {})).not.toThrow();
    });

    it('reports each asteroid at the copy nearest the query, so it is continuous across the seam', () => {
        const p: Point = { x: 0, y: 0 };
        const rand = mulberry32(5);
        for (let q = 0; q < 300; q++) {
            // Stand in a corner of the world, where half the view is across the seam.
            const x = rand() * 100;
            const y = rand() * 100;
            for (const [i, px, py] of near(1e6 + q, x, y, 900)) {
                asteroidAt(field, i, 1e6 + q, p);
                const shiftX = Math.round((px - p.x) / TORUS_SIZE);
                const shiftY = Math.round((py - p.y) / TORUS_SIZE);
                expect(px).toBeCloseTo(p.x + shiftX * TORUS_SIZE, 6); // same asteroid, other copy
                expect(py).toBeCloseTo(p.y + shiftY * TORUS_SIZE, 6);
                expect(Math.hypot(px - x, py - y)).toBeLessThanOrEqual(900 + field.radius[i]);
            }
        }
    });

    it('finds asteroids across the wall: no popping in or out at the corner', () => {
        // Whatever is within 900 of the (0,0) corner must be found, including rocks outside the walls.
        let outside = 0;
        for (let tick = 0; tick < 3000; tick += 7) {
            for (const [, px, py] of near(tick, 0, 0, 900)) if (px < 0 || py < 0) outside++;
        }
        expect(outside).toBeGreaterThan(0);
    });

    it('returns the same set whatever the call history', () => {
        const fresh = makeNearIndex(field);
        const warm = makeNearIndex(field);
        const a: number[] = [];
        const b: number[] = [];
        asteroidsNear(warm, 3e8, 100, 100, 50, () => {}); // anchor somewhere else entirely
        asteroidsNear(fresh, 5e8 + 20, 5000, 5000, 400, (i) => a.push(i));
        asteroidsNear(warm, 5e8 + 20, 5000, 5000, 400, (i) => b.push(i));
        expect(a.sort((m, n) => m - n)).toEqual(b.sort((m, n) => m - n));
    });

    it('visits far fewer asteroids than the field has for a ship-sized query', () => {
        const rand = mulberry32(3);
        let visited = 0;
        for (let q = 0; q < 1000; q++) {
            asteroidsNear(index, 1e8 + q, rand() * GAME_SIZE, rand() * GAME_SIZE, 20, () => visited++);
        }
        // About 500 * pi * 45^2 / 12000^2 = 0.02 true hits per query.
        expect(visited / 1000).toBeLessThan(1);
    });

    // Re-entrancy: drawing at one tick while a collision check runs at another, inside the visitor.
    describe('when the visitor calls asteroidsNear again', () => {
        const OUTER = { tick: 5e8, x: 5000, y: 5000, r: 900 };

        function outerWithInner(idx: ReturnType<typeof makeNearIndex>, innerIndex: ReturnType<typeof makeNearIndex>, innerTickGap: number) {
            const outer: number[] = [];
            const inner: Array<[number, number[]]> = [];
            asteroidsNear(idx, OUTER.tick, OUTER.x, OUTER.y, OUTER.r, (i, x, y) => {
                outer.push(i);
                const here: number[] = [];
                // A ship-sized check on this rock's position, a few ticks away.
                asteroidsNear(innerIndex, OUTER.tick + innerTickGap, x, y, 40, (j) => here.push(j));
                inner.push([i, here.sort((a, b) => a - b)]);
            });
            return { outer, inner };
        }

        for (const gap of [0, 20, 33, 40, 1000, -1000, 1e6]) {
            it(`still visits every asteroid exactly once, nested on the same index, inner call ${gap} ticks away`, () => {
                const idx = makeNearIndex(field);
                const { outer, inner } = outerWithInner(idx, idx, gap);
                expect(outer.length).toBeGreaterThan(3);
                expect(new Set(outer).size).toBe(outer.length);
                expect(outer.slice().sort((a, b) => a - b)).toEqual(bruteForce(field, OUTER.tick, OUTER.x, OUTER.y, OUTER.r));
                // ...and the inner answers are right too.
                const p: Point = { x: 0, y: 0 };
                for (const [i, found] of inner) {
                    asteroidAt(field, i, OUTER.tick, p);
                    expect(found).toEqual(bruteForce(field, OUTER.tick + gap, p.x, p.y, 40));
                }
            });
        }

        it('leaves the outer index alone when the inner call needs a rebuild', () => {
            const idx = makeNearIndex(field);
            outerWithInner(idx, idx, 1000);
            expect(idx.rebuilds).toBe(1); // only the outer query's own build
            expect(idx.depth).toBe(0);
        });

        it('never rebuilds either index when each caller holds its own', () => {
            const draw = makeNearIndex(field);
            const predict = makeNearIndex(field);
            outerWithInner(draw, predict, 1000);
            outerWithInner(draw, predict, 1000);
            expect(draw.rebuilds).toBe(1);
            expect(predict.rebuilds).toBe(1);
        });

        it('stays usable if the visitor throws', () => {
            const idx = makeNearIndex(field);
            expect(() => asteroidsNear(idx, OUTER.tick, OUTER.x, OUTER.y, OUTER.r, () => { throw new Error('boom'); })).toThrow('boom');
            expect(idx.depth).toBe(0);
            const ids: number[] = [];
            asteroidsNear(idx, 9e8, 5000, 5000, 900, (i) => ids.push(i)); // a rebuild, which a stuck depth would have skipped
            expect(ids.sort((a, b) => a - b)).toEqual(bruteForce(field, 9e8, 5000, 5000, 900));
        });
    });

    describe('alternating between two ticks far apart', () => {
        it('is correct on one shared index, but rebuilds every call; separate indexes rebuild once each', () => {
            const shared = makeNearIndex(field);
            const a = makeNearIndex(field);
            const b = makeNearIndex(field);
            const rand = mulberry32(21);
            for (let q = 0; q < 200; q++) {
                const x = rand() * GAME_SIZE;
                const y = rand() * GAME_SIZE;
                const tick = q % 2 === 0 ? 7e8 : 7e8 + 40;
                const want = bruteForce(field, tick, x, y, 300);
                for (const idx of [shared, q % 2 === 0 ? a : b]) {
                    const ids: number[] = [];
                    asteroidsNear(idx, tick, x, y, 300, (i) => ids.push(i));
                    expect(ids.sort((m, n) => m - n)).toEqual(want);
                }
            }
            expect(shared.rebuilds).toBe(200);
            expect([a.rebuilds, b.rebuilds]).toEqual([1, 1]);
        });
    });

    // `asteroidsNear` reports each rock at the copy nearest the query, so the wrap seam never shows
    // however wide the view (up to half the torus). Watch a window twice as wide as VIEW_RADIUS at the
    // corners and edges of the world, tick by tick: anything that enters must come in over the window's edge.
    it('never pops in or out of a view at the walls, even one wider than VIEW_RADIUS', () => {
        const half = VIEW_RADIUS * 2;
        const spots: Array<[number, number]> = [
            [0, 0], [GAME_SIZE, 0], [0, GAME_SIZE], [GAME_SIZE, GAME_SIZE],
            [0, GAME_SIZE / 2], [GAME_SIZE / 2, 0], [GAME_SIZE, GAME_SIZE / 2], [GAME_SIZE / 2, GAME_SIZE],
        ];
        const slack = field.maxSpeed + 1e-6;
        let entered = 0;
        for (const [sx, sy] of spots) {
            let before = new Map<number, [number, number]>();
            for (let tick = 1e6; tick < 1e6 + 6000; tick++) {
                const now = new Map<number, [number, number]>();
                asteroidsNear(index, tick, sx, sy, Math.hypot(half, half), (i, x, y) => {
                    // Visible = the rock's centre is in the window, whatever its size: the window is the strictest test.
                    if (Math.abs(x - sx) <= half && Math.abs(y - sy) <= half) now.set(i, [x, y]);
                });
                if (tick > 1e6) {
                    for (const [i, [x, y]] of now) {
                        if (before.has(i)) continue;
                        entered++;
                        // Came in over an edge: within one tick's travel of the window's boundary.
                        const edge = Math.max(Math.abs(x - sx), Math.abs(y - sy));
                        expect(edge).toBeGreaterThan(half - slack);
                    }
                    for (const [i] of before) {
                        if (now.has(i)) continue;
                        // Left over an edge too: its next position (found anywhere) is just outside the window.
                        const p: Point = { x: 0, y: 0 };
                        asteroidAt(field, i, tick, p);
                        let nearest = Infinity;
                        for (const shift of [-TORUS_SIZE, 0, TORUS_SIZE]) {
                            for (const shiftY of [-TORUS_SIZE, 0, TORUS_SIZE]) {
                                nearest = Math.min(nearest, Math.max(Math.abs(p.x + shift - sx), Math.abs(p.y + shiftY - sy)));
                            }
                        }
                        expect(nearest).toBeLessThan(half + slack);
                    }
                }
                before = now;
            }
        }
        expect(entered).toBeGreaterThan(100);
    });

    // Anyone drawing raw `asteroidAt` positions instead gets the seam, but it is VIEW_RADIUS beyond the walls.
    it('only wraps asteroids more than VIEW_RADIUS beyond the walls', () => {
        const before: Point = { x: 0, y: 0 };
        const after: Point = { x: 0, y: 0 };
        let wraps = 0;
        for (let i = 0; i < field.count; i++) {
            for (let tick = 5e8; tick < 5e8 + 6000; tick++) {
                asteroidAt(field, i, tick, before);
                asteroidAt(field, i, tick + 1, after);
                for (const [from, to] of [[before.x, after.x], [before.y, after.y]]) {
                    if (Math.abs(to - from) > 2 * field.maxSpeed) {
                        wraps++;
                        // Left across one seam, reappeared at the other: both are outside the walls by VIEW_RADIUS.
                        expect(Math.min(Math.abs(from + VIEW_RADIUS), Math.abs(from - GAME_SIZE - VIEW_RADIUS))).toBeLessThan(field.maxSpeed);
                    }
                }
            }
        }
        expect(wraps).toBeGreaterThan(50);
    });
});
