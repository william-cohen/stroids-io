/**
 * Measures the asteroid field. Run: `npm run bench --workspace shared` (node --expose-gc for the heap numbers).
 * Numbers are for the machine it runs on; compare the rows with each other.
 */
import { ASTEROID_SEED, GAME_SIZE, VIEW_RADIUS } from '../src/constants';
import { asteroidAt, asteroidsNear, makeField, makeNearIndex, TORUS_SIZE, wrapTorus } from '../src/sim/asteroids';
import type { Point } from '../src/sim/asteroids';
import { mulberry32 } from '../src/sim/rng';

const field = makeField(ASTEROID_SEED);
const near = makeNearIndex(field);
const rand = mulberry32(1);
const TICK0 = 9.2e8; // a large tick, like a world some months old
let sink = 0;
const visit = (i: number, x: number, y: number) => {
    sink += i + x + y;
};

/** Run `fn(n)` for n calls, best of 5 runs after a warm-up, in nanoseconds per call. */
function time(label: string, calls: number, fn: (n: number) => void): number {
    fn(Math.min(calls, 20000));
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
        const start = performance.now();
        fn(calls);
        best = Math.min(best, performance.now() - start);
    }
    const ns = (best * 1e6) / calls;
    console.log(`${label.padEnd(58)} ${ns.toFixed(0).padStart(8)} ns/call`);
    return ns;
}

/** The obvious alternative: test every asteroid. */
function bruteNear(tick: number, x: number, y: number, r: number): void {
    const half = TORUS_SIZE / 2;
    const cx = wrapTorus(x + VIEW_RADIUS);
    const cy = wrapTorus(y + VIEW_RADIUS);
    for (let i = 0; i < field.count; i++) {
        let dx = wrapTorus(field.startX[i] + field.vx[i] * tick) - cx;
        if (dx > half) dx -= TORUS_SIZE;
        else if (dx < -half) dx += TORUS_SIZE;
        let dy = wrapTorus(field.startY[i] + field.vy[i] * tick) - cy;
        if (dy > half) dy -= TORUS_SIZE;
        else if (dy < -half) dy += TORUS_SIZE;
        const reach = r + field.radius[i];
        if (dx * dx + dy * dy <= reach * reach) visit(i, x + dx, y + dy);
    }
}

// Random positions in the world, precomputed so the timing loop is only the query.
const POINTS = 4096;
const px = new Float64Array(POINTS);
const py = new Float64Array(POINTS);
for (let i = 0; i < POINTS; i++) {
    px[i] = rand() * GAME_SIZE;
    py[i] = rand() * GAME_SIZE;
}

console.log(`field: ${field.count} asteroids, torus ${TORUS_SIZE}, node ${process.version}\n`);

const out: Point = { x: 0, y: 0 };
time('asteroidAt (one asteroid, one tick)', 2_000_000, (n) => {
    for (let k = 0; k < n; k++) {
        asteroidAt(field, k % field.count, TICK0 + (k >> 9), out);
        sink += out.x;
    }
});

console.log('\n-- collision-sized query: radius 20 (what #38 calls per ship per tick) --');
// The server pattern: 100 ships at the same tick, then the next tick.
const SHIPS = 100;
const nearShip = time('asteroidsNear, r=20, 100 ships/tick, tick advances', 600_000, (n) => {
    for (let k = 0; k < n; k++) {
        const j = k % POINTS;
        asteroidsNear(near, TICK0 + Math.floor(k / SHIPS), px[j], py[j], 20, visit);
    }
});
const bruteShip = time('brute force over all 500, same queries', 60_000, (n) => {
    for (let k = 0; k < n; k++) {
        const j = k % POINTS;
        bruteNear(TICK0 + Math.floor(k / SHIPS), px[j], py[j], 20);
    }
});
console.log(`  -> ${(bruteShip / nearShip).toFixed(1)}x faster than brute force`);
time('asteroidsNear, r=20, tick jumps every call (worst case)', 100_000, (n) => {
    for (let k = 0; k < n; k++) {
        const j = k % POINTS;
        asteroidsNear(near, TICK0 + k * 100, px[j], py[j], 20, visit);
    }
});

console.log('\n-- view-sized query: radius 750 (what the client draws each frame) --');
const nearView = time('asteroidsNear, r=750, tick advances every call', 100_000, (n) => {
    for (let k = 0; k < n; k++) {
        const j = k % POINTS;
        asteroidsNear(near, TICK0 + k / 2, px[j], py[j], 750, visit);
    }
});
const bruteView = time('brute force over all 500, same queries', 100_000, (n) => {
    for (let k = 0; k < n; k++) {
        const j = k % POINTS;
        bruteNear(TICK0 + k / 2, px[j], py[j], 750);
    }
});
console.log(`  -> ${(bruteView / nearView).toFixed(1)}x faster than brute force`);

console.log('\n-- callers at different ticks: one shared index vs one each --');
// The client draws at tick T and predicts at T + 40 (about a 1.3 s round trip) on every frame.
{
    const shared = makeNearIndex(field);
    const draw = makeNearIndex(field);
    const predict = makeNearIndex(field);
    const run = (drawIdx: typeof shared, predictIdx: typeof shared) => (n: number) => {
        for (let k = 0; k < n; k++) {
            const j = k % POINTS;
            const t = TICK0 + k / 4;
            asteroidsNear(drawIdx, t, px[j], py[j], 750, visit);
            asteroidsNear(predictIdx, t + 40, px[j], py[j], 20, visit);
        }
    };
    const one = time('draw r=750 at T + predict r=20 at T+40, one shared index', 50_000, run(shared, shared));
    const two = time('draw r=750 at T + predict r=20 at T+40, an index each', 50_000, run(draw, predict));
    console.log(`  -> ${(one / two).toFixed(0)}x slower when they share (rebuilds over all runs: ${shared.rebuilds} vs ${draw.rebuilds + predict.rebuilds})`);
}

console.log('\n-- the visitor calls back in (draw, with a collision check inside the visitor at T + 40) --');
{
    const outer = makeNearIndex(field);
    const innerOwn = makeNearIndex(field);
    let tickNow = 0;
    const nestedSame = (i: number, x: number, y: number) => {
        sink += i;
        asteroidsNear(outer, tickNow + 40, x, y, 20, visit); // same index: falls back to scanning all 500
    };
    const nestedOwn = (i: number, x: number, y: number) => {
        sink += i;
        asteroidsNear(innerOwn, tickNow + 40, x, y, 20, visit);
    };
    const run = (visitor: typeof nestedSame) => (n: number) => {
        for (let k = 0; k < n; k++) {
            const j = k % POINTS;
            tickNow = TICK0 + k / 4;
            asteroidsNear(outer, tickNow, px[j], py[j], 750, visitor);
        }
    };
    const same = time('r=750 query, each of ~6.5 hits runs r=20 at T+40 on the SAME index', 20_000, run(nestedSame));
    const own = time('r=750 query, each of ~6.5 hits runs r=20 at T+40 on its own index', 20_000, run(nestedOwn));
    console.log(`  -> the guarded fallback is ${(same / own).toFixed(1)}x slower than giving the inner call its own index`);
}

console.log('\n-- per tick on the server --');
console.log(`  ${SHIPS} ships x r=20: ${((nearShip * SHIPS) / 1000).toFixed(1)} us of the 33333 us tick budget`);
console.log(`  500 ships x r=20: ${((nearShip * 500) / 1000).toFixed(1)} us`);

// Hits per query, to show the cells are doing their job.
let hits = 0;
for (let k = 0; k < 20000; k++) {
    asteroidsNear(near, TICK0 + k, px[k % POINTS], py[k % POINTS], 20, () => hits++);
}
let viewHits = 0;
for (let k = 0; k < 2000; k++) {
    asteroidsNear(near, TICK0 + k, px[k % POINTS], py[k % POINTS], 750, () => viewHits++);
}
console.log(`\nasteroids found per query: ${(hits / 20000).toFixed(3)} at r=20, ${(viewHits / 2000).toFixed(1)} at r=750 (of ${field.count})`);

// Allocation: heap growth over a million queries should be nil.
const gc = (globalThis as { gc?: () => void }).gc;
if (gc) {
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let k = 0; k < 1_000_000; k++) {
        const j = k % POINTS;
        asteroidsNear(near, TICK0 + (k >> 6), px[j], py[j], k & 1 ? 20 : 750, visit);
        asteroidAt(field, k % field.count, TICK0 + (k >> 6), out);
    }
    gc();
    const after = process.memoryUsage().heapUsed;
    console.log(`heap growth over 1,000,000 asteroidsNear + asteroidAt calls: ${((after - before) / 1024).toFixed(0)} KiB`);
} else {
    console.log('(run with node --expose-gc for the heap growth check)');
}
if (sink === 42) console.log(sink);
