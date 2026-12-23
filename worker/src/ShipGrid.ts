import { GAME_SIZE, VIEW_RADIUS } from '@stroids/shared';

/** Anything with a position the grid can bin. */
export interface Placed {
    ship: { x: number; y: number };
}

/**
 * A uniform grid over the world, for "who is within r of here". Cells are `cellSize`
 * wide (VIEW_RADIUS, so a view query touches a handful of cells). It is rebuilt from
 * scratch, not updated: World calls `build` once per snapshot tick, then queries it once
 * per client. Rebuilding is two passes over the ships with no allocation once warm,
 * which beats keeping items in cells as they move.
 *
 * Asteroids are not here: they have their own index (`makeNearIndex`).
 */
export class ShipGrid<T extends Placed> {
    private readonly cols: number;
    /** `start[c] .. start[c + 1]` is cell c's slice of `items`. */
    private readonly start: Int32Array;
    private readonly cursor: Int32Array;
    private items: T[] = [];
    private cellOf: Int32Array = new Int32Array(0);

    constructor(readonly cellSize: number = VIEW_RADIUS, readonly size: number = GAME_SIZE) {
        this.cols = Math.max(1, Math.ceil(size / cellSize));
        this.start = new Int32Array(this.cols * this.cols + 1);
        this.cursor = new Int32Array(this.cols * this.cols);
    }

    private col(v: number): number {
        const c = Math.floor(v / this.cellSize);
        return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c;
    }

    /** Index `ships` by where they are now. Replaces whatever was built before. */
    build(ships: ReadonlyArray<T>): void {
        const { start, cursor, cols } = this;
        start.fill(0);
        const n = ships.length;
        if (n > this.cellOf.length) this.cellOf = new Int32Array(Math.max(16, n * 2));
        for (let i = 0; i < n; i++) {
            const s = ships[i];
            const c = this.col(s.ship.y) * cols + this.col(s.ship.x);
            this.cellOf[i] = c;
            start[c + 1]++;
        }
        for (let c = 0; c < start.length - 1; c++) start[c + 1] += start[c];
        cursor.set(start.subarray(0, cursor.length));
        this.items.length = n;
        for (let i = 0; i < n; i++) this.items[cursor[this.cellOf[i]]++] = ships[i];
    }

    /** Push into `out` (cleared first) every ship within `r` of (x, y). Order is by cell. */
    query(x: number, y: number, r: number, out: T[]): T[] {
        out.length = 0;
        const { start, cols } = this;
        const r2 = r * r;
        const x1 = this.col(x + r);
        const y1 = this.col(y + r);
        for (let cy = this.col(y - r); cy <= y1; cy++) {
            for (let cx = this.col(x - r); cx <= x1; cx++) {
                const c = cy * cols + cx;
                for (let k = start[c]; k < start[c + 1]; k++) {
                    const s = this.items[k];
                    const dx = s.ship.x - x;
                    const dy = s.ship.y - y;
                    if (dx * dx + dy * dy <= r2) out.push(s);
                }
            }
        }
        return out;
    }
}
