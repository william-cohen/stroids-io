import { RESPAWN_TICKS, angleDelta, copyShip, createShip, type ShipState } from '@stroids/shared';

/** Snapshots kept per ship: 16 is over 2 s at 15 Hz, far more than the draw delay needs. */
const KEEP = 16;

/** One other ship: its name, its recent snapshots, and where it is drawn this frame. */
export class Track {
    /** Where to draw it, filled by `Interpolator.update`; meaningful only while `drawn`. */
    readonly pose: ShipState = createShip(0, 0);
    /** False until the draw time reaches the ship's first snapshot. */
    drawn = false;
    /** Once the ship has left view: the tick of its last snapshot. It is dropped when the draw time passes it. */
    leaveAfter = Infinity;
    private readonly ticks = new Float64Array(KEEP);
    private readonly states: ShipState[] = Array.from({ length: KEEP }, () => createShip(0, 0));
    /** Samples stored, and the slot of the oldest. Slot of the i-th oldest is (head + i) % KEEP. */
    private count = 0;
    private head = 0;

    constructor(readonly id: number, public name: string) {}

    get newestTick(): number {
        return this.count ? this.ticks[(this.head + this.count - 1) % KEEP] : -Infinity;
    }

    /** Snapshots at or after `tick`: how much is buffered ahead of the draw time. */
    ahead(tick: number): number {
        let n = 0;
        for (let i = 0; i < this.count; i++) if (this.ticks[(this.head + i) % KEEP] >= tick) n++;
        return n;
    }

    push(tick: number, s: ShipState): void {
        // Same socket, same order: a tick at or before the newest is a duplicate; ignore it.
        if (tick <= this.newestTick) return;
        let slot: number;
        if (this.count < KEEP) slot = (this.head + this.count++) % KEEP;
        else {
            slot = this.head;
            this.head = (this.head + 1) % KEEP;
        }
        this.ticks[slot] = tick;
        copyShip(s, this.states[slot]);
    }

    /**
     * Fill `pose` for `tick`. Between the two snapshots around it this blends them; before
     * the first it draws nothing, and past the last it holds the last (and returns
     * 'held': the buffer ran dry, which is what the draw delay is there to prevent).
     *
     * `pose.alive` is exact to the tick: a ship that died between two snapshots is dead
     * from its death tick (its respawn tick less RESPAWN_TICKS). A respawn is a teleport,
     * marked by a new `respawnTick`, so it is never blended: the ship shows at its new
     * spawn point from its respawn tick on.
     */
    sample(tick: number): 'ok' | 'held' | 'none' {
        const { count, head, ticks, states } = this;
        if (!count || tick < ticks[head]) return this.drawn = false, 'none';
        this.drawn = true;
        // Find the newest snapshot at or before `tick`.
        let i = 0;
        while (i + 1 < count && ticks[(head + i + 1) % KEEP] <= tick) i++;
        const a = states[(head + i) % KEEP];
        if (i + 1 === count) {
            copyShip(a, this.pose);
            return tick > ticks[(head + i) % KEEP] ? 'held' : 'ok';
        }
        const t0 = ticks[(head + i) % KEEP];
        const t1 = ticks[(head + i + 1) % KEEP];
        const b = states[(head + i + 1) % KEEP];
        if (b.alive && (!a.alive || a.respawnTick !== b.respawnTick)) {
            // Respawned between the two (and maybe died first): no path joins them.
            copyShip(tick >= b.respawnTick ? b : a, this.pose);
            if (tick < b.respawnTick) this.pose.alive = false;
        } else if (!a.alive) {
            copyShip(a, this.pose);
        } else {
            blend(a, b, (tick - t0) / (t1 - t0), t1 - t0, this.pose);
            // Died between the two: dead from the death tick.
            this.pose.alive = b.alive || tick < b.respawnTick - RESPAWN_TICKS;
        }
        return 'ok';
    }
}

/**
 * Other ships, drawn in the past between the snapshots around the draw time. A ship
 * exists from `enter` to `leave`; `leave` doesn't cut it off, it just stops waiting for
 * more snapshots, and the ship disappears once the draw time passes its last one, so a
 * ship flying out of view is seen all the way out.
 *
 * Positions are cubic Hermite curves through the two snapshots using their velocities
 * (the ship's own physics is smooth, so the curve follows it, where a straight line
 * would cut corners); angles take the short way round. Never extrapolates: past the
 * newest snapshot a ship is held and `held` counts it.
 */
export class Interpolator {
    private readonly tracks = new Map<number, Track>();
    /** Tracks replaced by a re-entry: still drawn until their last snapshot, so the ship doesn't blink out. */
    private readonly retired: Track[] = [];
    /** Frames on which some ship had no snapshot at or after the draw time. Should stay 0. */
    held = 0;
    /** Ships dropped after a Leave. */
    removed = 0;

    /**
     * A ship came into view. If the id already has a track (it left and came back, or
     * respawned), that track is not cut off: it plays out to its last snapshot while the
     * new one, which has none of the old one's snapshots, waits for its first.
     */
    enter(id: number, name: string): void {
        const old = this.tracks.get(id);
        if (old) {
            old.leaveAfter = Math.min(old.leaveAfter, old.newestTick);
            this.retired.push(old);
        }
        this.tracks.set(id, new Track(id, name));
    }

    /** A ship in view has a new name (#109): the track and any copy of it still playing out after a re-entry. */
    rename(id: number, name: string): void {
        const t = this.tracks.get(id);
        if (t) t.name = name;
        for (const r of this.retired) if (r.id === id) r.name = name;
    }

    leave(id: number): void {
        const t = this.tracks.get(id);
        if (t) t.leaveAfter = t.newestTick;
    }

    /** A snapshot's view of ship `id` at `tick`. Ships we were never introduced to are ignored. */
    add(id: number, tick: number, s: ShipState): void {
        this.tracks.get(id)?.push(tick, s);
    }

    /** Move every ship to `tick`, and drop those that have left and been seen out. */
    update(tick: number): void {
        // A NaN or infinite tick would pose every ship at NaN; leave the last frame as it is.
        if (!Number.isFinite(tick)) return;
        for (const [id, t] of this.tracks) {
            if (this.step(t, tick)) {
                this.tracks.delete(id);
                this.removed++;
            }
        }
        for (let i = this.retired.length - 1; i >= 0; i--) {
            if (this.step(this.retired[i], tick)) {
                this.retired.splice(i, 1);
                this.removed++;
            }
        }
    }

    /** Pose `t` at `tick`; true if it has left and been seen out. */
    private step(t: Track, tick: number): boolean {
        if (tick >= t.leaveAfter) return true;
        if (t.sample(tick) === 'held' && t.leaveAfter === Infinity) this.held++;
        return false;
    }

    get size(): number {
        return this.tracks.size;
    }

    /** Every ship to draw: current tracks, then any still playing out after a re-entry. */
    *values(): IterableIterator<Track> {
        yield* this.tracks.values();
        yield* this.retired;
    }

    get(id: number): Track | undefined {
        return this.tracks.get(id);
    }

    /** Snapshots buffered ahead of `tick`, fewest across ships (0 when there are none). */
    minDepth(tick: number): number {
        let min = Infinity;
        for (const t of this.tracks.values()) if (t.drawn && t.leaveAfter === Infinity) min = Math.min(min, t.ahead(tick));
        return min === Infinity ? 0 : min;
    }
}

/** Past this many ticks between two snapshots (a stall: they are normally 2 apart) the curve's tangents would swing a still ship wide, so blend in a straight line. */
const MAX_CURVE_SPAN = 4;

/** Hermite blend of `a` to `b`, `u` of the way, over `span` ticks. */
function blend(a: ShipState, b: ShipState, u: number, span: number, to: ShipState): void {
    if (span > MAX_CURVE_SPAN) {
        to.x = a.x + (b.x - a.x) * u;
        to.y = a.y + (b.y - a.y) * u;
    } else {
        hermite(a, b, u, span, to);
    }
    to.vx = a.vx + (b.vx - a.vx) * u;
    to.vy = a.vy + (b.vy - a.vy) * u;
    // The short way round: may leave [0, ANGLE_UNITS) (it is only ever drawn).
    to.angle = a.angle + angleDelta(b.angle, a.angle) * u;
    to.thrusting = a.thrusting;
    to.respawnTick = a.respawnTick;
    to.score = a.score;
    to.grace = a.grace;
    to.shielded = a.shielded;
    to.shieldLinger = a.shieldLinger;
    to.bubble = a.bubble;
    to.bubbleReadyTick = a.bubbleReadyTick;
    to.rammed = a.rammed;
}

function hermite(a: ShipState, b: ShipState, u: number, span: number, to: ShipState): void {
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    to.x = h00 * a.x + h10 * span * a.vx + h01 * b.x + h11 * span * b.vx;
    to.y = h00 * a.y + h10 * span * a.vy + h01 * b.y + h11 * span * b.vy;
}
