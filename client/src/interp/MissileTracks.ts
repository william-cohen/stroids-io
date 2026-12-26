import { MISSILE_SPEED, angleDelta, cosA, sinA, type MissileGone, type MissileState } from '@stroids/shared';

/** Snapshots kept per missile: plenty for the draw delay. */
const KEEP = 8;
/** Past its newest snapshot a missile is drawn flying on, at most this many ticks: its flight is simple. */
const MAX_AHEAD = 4;

/** Where a missile is drawn. Angle in binary units, fractional. */
export interface MissilePose { x: number; y: number; angle: number }

/** One missile as the snapshots show it: its samples, and how it ended once told. */
export class MissileTrack {
    readonly pose: MissilePose = { x: 0, y: 0, angle: 0 };
    /** False until the draw time reaches its first snapshot. */
    drawn = false;
    /** Its last snapshot's tick once it is out of view (with no end heard): dropped when the draw time passes it. */
    leaveAfter = Infinity;
    /** How it ended (MissileGone), once heard. */
    end: MissileGone | undefined;
    shooter = 0;
    target = 0;
    born = 0;
    /** Ours only: how far its drawing has moved from our tick to the interp tick, 0 to 1, never back (Session). */
    blend = 0;
    private readonly ticks = new Float64Array(KEEP);
    private readonly xs = new Float64Array(KEEP);
    private readonly ys = new Float64Array(KEEP);
    private readonly angles = new Float64Array(KEEP);
    private count = 0;
    private head = 0;

    constructor(readonly id: number) {}

    get newestTick(): number {
        return this.count ? this.ticks[(this.head + this.count - 1) % KEEP] : -Infinity;
    }

    /** Its newest snapshot into `into` (none: left as it is). */
    newest(into: MissileState): void {
        if (!this.count) return;
        const a = (this.head + this.count - 1) % KEEP;
        into.id = this.id;
        into.shooter = this.shooter;
        into.target = this.target;
        into.born = this.born;
        into.x = this.xs[a];
        into.y = this.ys[a];
        into.angle = this.angles[a];
    }

    push(tick: number, m: MissileState): void {
        if (tick <= this.newestTick) return;
        let slot: number;
        if (this.count < KEEP) slot = (this.head + this.count++) % KEEP;
        else {
            slot = this.head;
            this.head = (this.head + 1) % KEEP;
        }
        this.ticks[slot] = tick;
        this.xs[slot] = m.x;
        this.ys[slot] = m.y;
        this.angles[slot] = m.angle;
        this.shooter = m.shooter;
        this.target = m.target;
        this.born = m.born;
        this.leaveAfter = Infinity;
    }

    /**
     * Pose it at `tick`: between the two snapshots around it in a straight line (12 units a tick, so
     * a chord is as good as a curve), past the newest flying on along its angle for up to MAX_AHEAD
     * ticks, and at its end point from the tick it ended. Before the first snapshot, not drawn.
     */
    sample(tick: number): void {
        const { count, head, ticks } = this;
        if (!count || tick < ticks[head]) {
            this.drawn = false;
            return;
        }
        this.drawn = true;
        const end = this.end;
        if (end && tick >= end.tick) {
            this.pose.x = end.x;
            this.pose.y = end.y;
            return;
        }
        let i = 0;
        while (i + 1 < count && ticks[(head + i + 1) % KEEP] <= tick) i++;
        const a = (head + i) % KEEP;
        if (i + 1 === count) {
            const ahead = Math.min(MAX_AHEAD, tick - ticks[a]);
            this.pose.x = this.xs[a] + cosA(Math.round(this.angles[a])) * MISSILE_SPEED * ahead;
            this.pose.y = this.ys[a] + sinA(Math.round(this.angles[a])) * MISSILE_SPEED * ahead;
            this.pose.angle = this.angles[a];
            if (end) {
                // Told how it ended, between the newest snapshot and the end: head for the end point.
                const u = Math.min(1, (tick - ticks[a]) / Math.max(1, end.tick - ticks[a]));
                this.pose.x = this.xs[a] + (end.x - this.xs[a]) * u;
                this.pose.y = this.ys[a] + (end.y - this.ys[a]) * u;
            }
            return;
        }
        const b = (head + i + 1) % KEEP;
        const u = (tick - ticks[a]) / (ticks[b] - ticks[a]);
        this.pose.x = this.xs[a] + (this.xs[b] - this.xs[a]) * u;
        this.pose.y = this.ys[a] + (this.ys[b] - this.ys[a]) * u;
        this.pose.angle = this.angles[a] + angleDelta(this.angles[b], this.angles[a]) * u;
    }
}

/**
 * Missiles as the snapshots show them, drawn at the interp tick like other ships (#79). A missile
 * not in a snapshot has left view (or ended: MissileGone says so, and where); it is drawn out to its
 * last snapshot, or to its end.
 */
export class MissileTracks {
    private readonly tracks = new Map<number, MissileTrack>();
    private readonly seen = new Set<number>();

    /** A snapshot's missiles at `tick`. */
    add(tick: number, missiles: readonly MissileState[]): void {
        const { seen } = this;
        seen.clear();
        for (const m of missiles) {
            let t = this.tracks.get(m.id);
            // An id used again while the last missile with it is still drawn out to its end: wait.
            if (t?.end) continue;
            if (!t) this.tracks.set(m.id, (t = new MissileTrack(m.id)));
            t.push(tick, m);
            seen.add(m.id);
        }
        for (const t of this.tracks.values()) {
            if (!seen.has(t.id) && !t.end && t.leaveAfter === Infinity) t.leaveAfter = t.newestTick;
        }
    }

    /** A missile ended. One never seen is drawn only as its end. */
    ended(g: MissileGone): void {
        const t = this.tracks.get(g.id);
        if (!t) return;
        t.end = g;
        t.leaveAfter = Infinity;
    }

    /**
     * Pose every missile at `tick`; one whose end the draw time has reached goes to `onEnd` once, and
     * is dropped, as is one seen out of view.
     */
    update(tick: number, onEnd?: (t: MissileTrack) => void): void {
        if (!Number.isFinite(tick)) return;
        for (const [id, t] of this.tracks) {
            if (t.end && tick >= t.end.tick) {
                t.sample(tick);
                onEnd?.(t);
                this.tracks.delete(id);
            } else if (tick >= t.leaveAfter) {
                this.tracks.delete(id);
            } else {
                t.sample(tick);
            }
        }
    }

    get(id: number): MissileTrack | undefined {
        return this.tracks.get(id);
    }

    values(): IterableIterator<MissileTrack> {
        return this.tracks.values();
    }

    get size(): number {
        return this.tracks.size;
    }

    clear(): void {
        this.tracks.clear();
    }
}
