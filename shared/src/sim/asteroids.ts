/**
 * The asteroid field: a pure function of (seed, index, tick). Nothing here is ever stored per tick
 * or sent over the wire; the server sends `seed` once and every client computes the same field.
 *
 * Asteroids fly in straight lines on a torus of side `TORUS_SIZE`, which is larger than the world
 * by `VIEW_RADIUS` on every side, so the wrap seam is always beyond the walls and off screen.
 * They pass through each other and nothing pushes them.
 *
 * Only bit-exact math is used (`+ - * /`, `Math.sqrt`, `Math.floor`, `Math.imul`): no `Math.sin`
 * or `Math.cos`. The golden test in `asteroids.test.ts` pins the positions.
 *
 * Coordinates: callers use world coordinates (ships live in [0, GAME_SIZE]²). Internally positions
 * are in torus coordinates [0, TORUS_SIZE)², which is world + VIEW_RADIUS.
 */
import { ASTEROID_COUNT, GAME_SIZE, TICK_RATE, VIEW_RADIUS } from '../constants';
import { mix32, mulberry32 } from './rng';

/** Side of the torus the asteroids live on. */
export const TORUS_SIZE = GAME_SIZE + 2 * VIEW_RADIUS;

/** Torus coordinate = world coordinate + this. */
const OFFSET = VIEW_RADIUS;
const HALF_TORUS = TORUS_SIZE / 2;

/** Radius of an asteroid by size class (1 to 3): `radius = RADIUS_BY_SIZE[size]`. From the 2019 Java server. */
const RADIUS_BY_SIZE = [0, 10, 15, 25];

/** The biggest asteroid radius there is. */
const MAX_ROCK_RADIUS = RADIUS_BY_SIZE[3];

/**
 * The largest `r` `asteroidsNear` accepts. Past this a query circle could touch the same rock
 * through both sides of the torus, and only the nearer copy would be reported.
 */
export const MAX_NEAR_RADIUS = TORUS_SIZE / 2 - MAX_ROCK_RADIUS;

/** Java: `VEL_SCALE * (6 - 1.5 * size)` world units per second, so small rocks are fast. */
const VEL_SCALE = 30;

/** Spin is at most this many radians per tick either way (about 1.5 rad/s). Cosmetic only. */
const MAX_SPIN = 0.05;

/** Spatial index: the torus is cut into GRID x GRID cells. 24 x 24 cells of 500 units hold ~0.9 rocks each. */
const GRID = Math.round(TORUS_SIZE / 500);
const CELL_SIZE = TORUS_SIZE / GRID;

/**
 * The index is built for one anchor tick and reused for queries within this many ticks of it,
 * by widening the search by how far an asteroid can have moved since (`maxSpeed * |tick - anchor|`).
 */
const REBUILD_TICKS = 32;

export interface AsteroidField {
    readonly seed: number;
    readonly count: number;
    /** Torus position at tick 0, in [0, TORUS_SIZE). */
    readonly startX: Float64Array;
    readonly startY: Float64Array;
    /** Velocity in world units per tick. */
    readonly vx: Float64Array;
    readonly vy: Float64Array;
    readonly radius: Float64Array;
    /** Radians per tick. Only for drawing, so `Math.sin` of it is fine on a client. */
    readonly spin: Float64Array;
    /** Largest speed (units per tick) and radius in the field. */
    readonly maxSpeed: number;
    readonly maxRadius: number;
}

export interface Point {
    x: number;
    y: number;
}

/**
 * A spatial index over a field, for `asteroidsNear`. It is a cache built for one anchor tick, so it is
 * mutable: **each caller makes its own** with `makeNearIndex` (the server tick, the client's drawing and
 * the client's prediction each hold one), because callers that ask about different ticks would
 * otherwise rebuild it on every call. Never share one between threads.
 */
export interface NearIndex {
    readonly field: AsteroidField;
    /** Tick the cells were built for; NaN before the first query. */
    anchor: number;
    /** Cell c holds items[cellStart[c] .. cellStart[c + 1]). */
    readonly cellStart: Int32Array;
    readonly items: Int32Array;
    readonly cellOf: Int32Array;
    /** Queries in progress on this index (more than 1 means a visitor called back in). */
    depth: number;
    /** How many times the cells were rebuilt: for tests and benchmarks. */
    rebuilds: number;
}

/** Called by `asteroidsNear` with an asteroid's index and its position as a world coordinate. */
export type AsteroidVisitor = (index: number, x: number, y: number) => void;

/** Wrap `v` into [0, TORUS_SIZE). Uses only exact arithmetic, so it is the same everywhere. */
export function wrapTorus(v: number): number {
    let r = v - Math.floor(v / TORUS_SIZE) * TORUS_SIZE;
    // v / TORUS_SIZE can round across an integer, leaving r a hair outside [0, TORUS_SIZE).
    if (r < 0) r += TORUS_SIZE;
    if (r >= TORUS_SIZE) r -= TORUS_SIZE;
    return r;
}

/** Build the field for a seed. Asteroid `i` depends only on `(seed, i)`, not on `count`. */
export function makeField(seed: number, count: number = ASTEROID_COUNT): AsteroidField {
    const startX = new Float64Array(count);
    const startY = new Float64Array(count);
    const vx = new Float64Array(count);
    const vy = new Float64Array(count);
    const radius = new Float64Array(count);
    const spin = new Float64Array(count);
    let maxSpeed = 0;
    let maxRadius = 0;

    for (let i = 0; i < count; i++) {
        const rand = mulberry32(mix32(seed, i));
        startX[i] = rand() * TORUS_SIZE;
        startY[i] = rand() * TORUS_SIZE;

        // A uniform direction without trig: rejection-sample the unit disc, then normalise.
        let dx = 0;
        let dy = 0;
        let d2 = 0;
        do {
            dx = rand() * 2 - 1;
            dy = rand() * 2 - 1;
            d2 = dx * dx + dy * dy;
        } while (d2 === 0 || d2 > 1);
        const length = Math.sqrt(d2);

        const size = (i % 3) + 1;
        const speed = (VEL_SCALE * (6 - 1.5 * size)) / TICK_RATE;
        vx[i] = (dx / length) * speed;
        vy[i] = (dy / length) * speed;
        radius[i] = RADIUS_BY_SIZE[size];
        spin[i] = (rand() * 2 - 1) * MAX_SPIN;

        maxSpeed = Math.max(maxSpeed, Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]));
        maxRadius = Math.max(maxRadius, radius[i]);
    }

    return {
        seed,
        count,
        startX,
        startY,
        vx,
        vy,
        radius,
        spin,
        maxSpeed,
        maxRadius,
    };
}

/** A fresh index for `asteroidsNear`. Cheap (three small arrays); make one per caller. */
export function makeNearIndex(field: AsteroidField): NearIndex {
    return {
        field,
        anchor: NaN,
        cellStart: new Int32Array(GRID * GRID + 1),
        items: new Int32Array(field.count),
        cellOf: new Int32Array(field.count),
        depth: 0,
        rebuilds: 0,
    };
}

/**
 * Write the world position of asteroid `i` at `tick` into `out`. `tick` may be fractional
 * (for drawing between ticks). Does not allocate.
 */
export function asteroidAt(field: AsteroidField, i: number, tick: number, out: Point): void {
    out.x = wrapTorus(field.startX[i] + field.vx[i] * tick) - OFFSET;
    out.y = wrapTorus(field.startY[i] + field.vy[i] * tick) - OFFSET;
}

function rebuildIndex(index: NearIndex, anchor: number): void {
    const { field, cellStart, items, cellOf } = index;
    cellStart.fill(0);
    for (let i = 0; i < field.count; i++) {
        const cx = Math.min(GRID - 1, Math.floor(wrapTorus(field.startX[i] + field.vx[i] * anchor) / CELL_SIZE));
        const cy = Math.min(GRID - 1, Math.floor(wrapTorus(field.startY[i] + field.vy[i] * anchor) / CELL_SIZE));
        const cell = cy * GRID + cx;
        cellOf[i] = cell;
        cellStart[cell + 1]++;
    }
    for (let c = 0; c < GRID * GRID; c++) cellStart[c + 1] += cellStart[c];
    // Scatter, using cellStart[c] as the write cursor, then shift it back.
    for (let i = 0; i < field.count; i++) items[cellStart[cellOf[i]]++] = i;
    for (let c = GRID * GRID; c > 0; c--) cellStart[c] = cellStart[c - 1];
    cellStart[0] = 0;
    index.anchor = anchor;
    index.rebuilds++;
}

/** The exact test for one asteroid: visit it if its circle touches the query circle. (cx, cy) is the query in torus coordinates. */
function visitIfTouching(
    field: AsteroidField,
    i: number,
    tick: number,
    cx: number,
    cy: number,
    x: number,
    y: number,
    r: number,
    visit: AsteroidVisitor,
): void {
    let dx = wrapTorus(field.startX[i] + field.vx[i] * tick) - cx;
    if (dx > HALF_TORUS) dx -= TORUS_SIZE;
    else if (dx < -HALF_TORUS) dx += TORUS_SIZE;
    let dy = wrapTorus(field.startY[i] + field.vy[i] * tick) - cy;
    if (dy > HALF_TORUS) dy -= TORUS_SIZE;
    else if (dy < -HALF_TORUS) dy += TORUS_SIZE;
    const reach = r + field.radius[i];
    if (dx * dx + dy * dy <= reach * reach) visit(i, x + dx, y + dy);
}

/**
 * Call `visit(i, x, y)` for every asteroid whose circle touches the circle of radius `r` around
 * world point (`x`, `y`) at `tick`. (x, y) is the nearest copy of the asteroid to the query
 * point, so it is continuous with it even when the asteroid is across the torus seam.
 *
 * - `tick`, `x`, `y` and `r` must be finite and `0 <= r <= MAX_NEAR_RADIUS`, or this throws a RangeError
 *   (a NaN position that quietly found nothing would let a ship fly through rocks).
 * - Order is unspecified, and may differ between calls with the same arguments. Don't depend on it.
 * - Does not allocate, as long as `visit` is a long-lived function. Cost is about the number of asteroids
 *   in the cells near the query, not the size of the field.
 * - Rebuilding the cells costs about 12 µs. It happens when `tick` is more than 32 from the index's anchor,
 *   so give each caller that works at its own tick its own `NearIndex`.
 * - `visit` may call `asteroidsNear` again, on the same index or another. A nested call that would need to
 *   rebuild the cells (which would corrupt the outer walk) scans every asteroid instead: correct, just slower.
 *   If `visit` throws, the index is still usable.
 */
export function asteroidsNear(
    index: NearIndex,
    tick: number,
    x: number,
    y: number,
    r: number,
    visit: AsteroidVisitor,
): void {
    if (!Number.isFinite(tick + x + y + r) || r < 0 || r > MAX_NEAR_RADIUS) {
        throw new RangeError(`asteroidsNear: bad query (tick ${tick}, x ${x}, y ${y}, r ${r}; r must be 0 to ${MAX_NEAR_RADIUS})`);
    }
    const field = index.field;
    const cx = wrapTorus(x + OFFSET);
    const cy = wrapTorus(y + OFFSET);

    const stale = !(Math.abs(tick - index.anchor) <= REBUILD_TICKS);
    if (stale && index.depth > 0) {
        // Called back in from `visit`, at a tick the cells are not built for: rebuilding would rewrite
        // the arrays the outer query is walking. Scan everything instead.
        for (let i = 0; i < field.count; i++) visitIfTouching(field, i, tick, cx, cy, x, y, r, visit);
        return;
    }
    if (stale) rebuildIndex(index, Math.round(tick));

    // How far from the query centre an asteroid's anchor-tick position can be and still touch it.
    const reach = r + field.maxRadius + field.maxSpeed * Math.abs(tick - index.anchor);

    let gx0 = Math.floor((cx - reach) / CELL_SIZE);
    let nx = Math.floor((cx + reach) / CELL_SIZE) - gx0 + 1;
    if (nx >= GRID) {
        gx0 = 0;
        nx = GRID;
    }
    let gy0 = Math.floor((cy - reach) / CELL_SIZE);
    let ny = Math.floor((cy + reach) / CELL_SIZE) - gy0 + 1;
    if (ny >= GRID) {
        gy0 = 0;
        ny = GRID;
    }

    const { cellStart, items } = index;
    index.depth++;
    try {
        for (let j = 0; j < ny; j++) {
            let gy = gy0 + j;
            if (gy < 0) gy += GRID;
            else if (gy >= GRID) gy -= GRID;
            for (let k = 0; k < nx; k++) {
                let gx = gx0 + k;
                if (gx < 0) gx += GRID;
                else if (gx >= GRID) gx -= GRID;
                const cell = gy * GRID + gx;
                for (let n = cellStart[cell], end = cellStart[cell + 1]; n < end; n++) {
                    visitIfTouching(field, items[n], tick, cx, cy, x, y, r, visit);
                }
            }
        }
    } finally {
        index.depth--;
    }
}
