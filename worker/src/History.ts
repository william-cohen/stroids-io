import { DRAG, THRUST, VIEW_LAG_MAX } from '@stroids/shared';
import type { Fighter } from './Combat';

/** Ticks of position kept per ship: a power of two above VIEW_LAG_MAX. */
export const HISTORY_TICKS = 16;
const MASK = HISTORY_TICKS - 1;
/**
 * The most a ship moves in one tick, rounded up: its speed never passes THRUST / DRAG (17.1)
 * and the walls only stop it. So a ship `n` ticks back was within `n * MAX_TICK_MOVE` of here.
 */
export const MAX_TICK_MOVE = Math.ceil(THRUST / DRAG) + 1;
/** The smoothed view lag moves this many ticks at most per update (a snapshot tick): 0 to 15 in a second. */
export const VIEW_LAG_STEP = 1;

/** One ship's past. */
interface Track {
    readonly x: Float64Array;
    readonly y: Float64Array;
    /** The first tick of the unbroken run the ring holds: no position from before it is kept. */
    from: number;
    /** The last tick recorded, or -1 while dead (and before the first). */
    last: number;
    /** `respawnTick` of the life being recorded: a new life starts a new run. */
    life: number;
    /** The shooter's smoothed view lag in ticks, 0 to VIEW_LAG_MAX. */
    lag: number;
}

/** Where a ship was; filled in by `History.at`. */
export interface At {
    x: number;
    y: number;
}

/**
 * Every ship's position for each of the last HISTORY_TICKS ticks, so a lock can test its target
 * where the shooter's screen drew it (#88). No allocation per tick once a ship has its track.
 *
 * A run is unbroken ticks of one life. Death, a respawn and a stall's skipped ticks each end
 * one, and so does a jump further than a ship can fly in a tick (a dev spawn, a test moving it),
 * so nothing is ever tested where a ship was before them: a ship asked about further back
 * than its run is where the run began. Within a run every tick moves at most MAX_TICK_MOVE,
 * which is what lets Combat find, from where ships are now, everyone who was in range then.
 */
export class History<P extends Fighter> {
    private readonly tracks = new Map<P, Track>();

    /** Note where everyone is after tick `t`. Every tick, after it is stepped. */
    record(players: Iterable<P>, t: number): void {
        for (const p of players) {
            const tr = this.track(p);
            const s = p.ship;
            if (!s.alive) {
                tr.last = -1;
                continue;
            }
            if (tr.last !== t - 1 || tr.life !== s.respawnTick || jumped(tr, t, s.x, s.y)) {
                tr.from = t;
                tr.life = s.respawnTick;
            }
            tr.last = t;
            tr.x[t & MASK] = s.x;
            tr.y[t & MASK] = s.y;
        }
    }

    /**
     * Steer `p`'s smoothed view lag toward what it last reported, clamped to VIEW_LAG_MAX, by
     * VIEW_LAG_STEP at most; return it. Once per update. A value that jumps about only drags it
     * a tick at a time, and never past the clamp.
     */
    steerLag(p: P): number {
        const tr = this.track(p);
        const want = Math.min(VIEW_LAG_MAX, Math.max(0, Math.round(p.viewLag ?? 0) || 0));
        tr.lag += Math.max(-VIEW_LAG_STEP, Math.min(VIEW_LAG_STEP, want - tr.lag));
        return tr.lag;
    }

    /** `p`'s smoothed view lag (0 before any update). */
    lagOf(p: P): number {
        return this.tracks.get(p)?.lag ?? 0;
    }

    /**
     * Where `p` was `back` ticks before `t` (at most HISTORY_TICKS - 1), or where its run began
     * if that is later. Where it is now if it wasn't recorded at `t`.
     */
    at(p: P, back: number, t: number, out: At): At {
        const tr = this.tracks.get(p);
        if (!tr || tr.last !== t || back <= 0) {
            out.x = p.ship.x;
            out.y = p.ship.y;
            return out;
        }
        const u = Math.max(tr.from, t - Math.min(back, MASK));
        out.x = tr.x[u & MASK];
        out.y = tr.y[u & MASK];
        return out;
    }

    forget(p: P): void {
        this.tracks.delete(p);
    }

    /** Ships with a track: for tests, to see none is kept for a ship that left. */
    get size(): number {
        return this.tracks.size;
    }

    private track(p: P): Track {
        let tr = this.tracks.get(p);
        if (!tr) {
            tr = { x: new Float64Array(HISTORY_TICKS), y: new Float64Array(HISTORY_TICKS), from: 0, last: -1, life: -1, lag: 0 };
            this.tracks.set(p, tr);
        }
        return tr;
    }
}

/** Whether (x, y) at tick t is further from where the track had it at t - 1 than a ship can fly. */
function jumped(tr: Track, t: number, x: number, y: number): boolean {
    const dx = x - tr.x[(t - 1) & MASK];
    const dy = y - tr.y[(t - 1) & MASK];
    return dx * dx + dy * dy > MAX_TICK_MOVE * MAX_TICK_MOVE;
}
