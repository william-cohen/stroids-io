import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, LOCK_GRACE_TICKS, LOCK_RANGE, LockKind, SNAPSHOT_EVERY, VIEW_LAG_MAX,
    createShip, killShip, makeField, makeNearIndex, type ShipState,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { MAX_TICK_MOVE, VIEW_LAG_STEP } from '../src/History';
import { ShipGrid } from '../src/ShipGrid';

interface P { id: number; ship: ShipState; viewLag?: number }

/** A ship at (x, y), alive and unprotected, facing `deg` degrees (0 is +x). */
function ship(id: number, x: number, y: number, deg = 0, viewLag?: number): P {
    return { id, ship: createShip(x, y, Math.round((deg * ANGLE_UNITS) / 360)), viewLag };
}

const face = (p: P, deg: number) => { p.ship.angle = Math.round((deg * ANGLE_UNITS) / 360); };
const at = (p: P, x: number, y: number) => { p.ship.x = x; p.ship.y = y; };

/**
 * A Combat run tick by tick as the World does: `record` every tick, `update` on snapshot ticks.
 * `each(t)` moves ships before tick t is recorded.
 */
function world(players: P[]) {
    const combat = new Combat<P>(makeNearIndex(makeField(ASTEROID_SEED, 0)));
    const grid = new ShipGrid<P>();
    let t = 0;
    const one = (each?: (t: number) => void) => {
        t++;
        each?.(t);
        combat.record(players, t);
        if (t % SNAPSHOT_EVERY === 0) {
            grid.build(players);
            combat.update(players, grid, t);
        }
    };
    return {
        combat,
        get t() { return t; },
        runTo(until: number, each?: (t: number) => void) { while (t < until) one(each); },
        /** A stall: the World skips to `tick` (no tick in between is stepped or recorded). */
        skipTo(tick: number) { t = tick - 1; },
        /** Run until `p` has no lock (at most `limit` ticks): the tick it was lost on. */
        lostAt(p: P, limit = 200) {
            const end = t + limit;
            while (t < end) {
                one();
                if (combat.lockOf(p).kind === LockKind.None) return t;
            }
            return -1;
        },
    };
}

/** Lock a (lag `lag`) on b ahead, let a's lag settle, then put b behind a at once: the tick it is lost. */
function lostAfterMove(lag: number): { moved: number; lost: number } {
    const a = ship(1, 5000, 5000, 0, lag);
    const b = ship(2, 5300, 5000);
    const w = world([a, b]);
    w.runTo(100);
    expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2 });
    expect(w.combat.history.lagOf(a)).toBe(Math.min(lag, VIEW_LAG_MAX));
    const moved = w.t + 1;
    at(b, 4700, 5000);
    return { moved, lost: w.lostAt(a) };
}

describe('Combat: targets where the shooter saw them (#88)', () => {
    it('loses a target that left the arc its view lag later than a shooter with none (to the snapshot tick)', () => {
        const none = lostAfterMove(0);
        expect(none.lost - none.moved).toBeGreaterThan(LOCK_GRACE_TICKS);
        for (let lag = 1; lag <= VIEW_LAG_MAX; lag++) {
            const r = lostAfterMove(lag);
            // The move is on an odd tick, so an odd lag first shows it on a snapshot tick: one sooner.
            expect(r.lost - r.moved, `lag ${lag}`).toBe(none.lost - none.moved + lag - (lag % 2));
        }
    });

    it('a client that reports 255, or a value that jumps about, gets no more than VIEW_LAG_MAX', () => {
        const max = lostAfterMove(VIEW_LAG_MAX);
        const liar = lostAfterMove(255);
        expect(liar.lost - liar.moved).toBe(max.lost - max.moved);

        const a = ship(1, 5000, 5000, 0, 0);
        const w = world([a]);
        const seen: number[] = [];
        w.runTo(400, (t) => {
            // Jumps between 0 and 255 every so often, and once a NaN.
            a.viewLag = t === 333 ? NaN : (t >> 3) % 3 === 0 ? 0 : 255;
            if (t % SNAPSHOT_EVERY === 0) seen.push(w.combat.history.lagOf(a));
        });
        expect(Math.max(...seen)).toBe(VIEW_LAG_MAX);
        expect(Math.min(...seen)).toBeGreaterThanOrEqual(0);
        for (let i = 1; i < seen.length; i++) expect(Math.abs(seen[i] - seen[i - 1])).toBeLessThanOrEqual(VIEW_LAG_STEP);
    });

    it('picks the ship nearest the nose where the screen drew them, not where they are', () => {
        const pick = (lag: number) => {
            const a = ship(1, 5000, 5000, 180, lag);
            const b = ship(2, 5300, 5000);
            const c = ship(3, 5000 + 300 * Math.cos(0.35), 5000 + 300 * Math.sin(0.35));
            const w = world([a, b, c]);
            // Until tick 100, c is 20° off a's nose (once it turns) and b on it; then they swap.
            w.runTo(100);
            at(b, c.ship.x, c.ship.y);
            at(c, 5300, 5000);
            face(a, 0);
            w.runTo(102);
            return w.combat.lockOf(a).id;
        };
        expect(pick(0)).toBe(3);
        expect(pick(10)).toBe(2);
    });

    it('finds a target that was in range then and is out now, and not the reverse', () => {
        const lockAfterMove = (from: number, to: number, lag: number) => {
            const a = ship(1, 5000, 5000, 180, lag);
            const b = ship(2, 5000 + from, 5000);
            const w = world([a, b]);
            w.runTo(100);
            at(b, 5000 + to, 5000);
            face(a, 0);
            w.runTo(102);
            return w.combat.lockOf(a).kind;
        };
        // 10 ticks of lag: the grid must reach LOCK_RANGE + 10 x MAX_TICK_MOVE to find a ship once at 590.
        const far = LOCK_RANGE + 10 * MAX_TICK_MOVE - 5;
        expect(lockAfterMove(590, far, 10)).toBe(LockKind.Ship);
        expect(lockAfterMove(590, far, 0)).toBe(LockKind.None);
        expect(lockAfterMove(far, 590, 10)).toBe(LockKind.None);
        expect(lockAfterMove(far, 590, 0)).toBe(LockKind.Ship);
    });

    describe('no lock from a position before', () => {
        /**
         * b sits in a's arc for 100 ticks while a can't lock (protected), then `event` moves b
         * behind a; a's protection ends on the next tick. A lock then would come from before.
         */
        const after = (event: (w: ReturnType<typeof world>, a: P, b: P) => void) => {
            const a = ship(1, 5000, 5000, 0, VIEW_LAG_MAX);
            const b = ship(2, 5300, 5000);
            a.ship.shielded = true;
            const w = world([a, b]);
            w.runTo(100);
            expect(w.combat.history.lagOf(a)).toBe(VIEW_LAG_MAX);
            event(w, a, b);
            a.ship.shielded = false;
            const kinds: number[] = [];
            const end = w.t + 2 * VIEW_LAG_MAX;
            w.runTo(end, (t) => { if (t % SNAPSHOT_EVERY === 0) kinds.push(w.combat.lockOf(a).kind); });
            return kinds;
        };

        it('nothing happened (the control): the screen still shows b ahead, so a locks it', () => {
            expect(after((_w, _a, b) => at(b, 4700, 5000))).toContain(LockKind.Ship);
        });

        it('a death and respawn', () => {
            expect(after((w, _a, b) => {
                killShip(b.ship, w.t + 1);
                w.runTo(w.t + 2);
                b.ship.alive = true;
                b.ship.respawnTick = w.t + 1;
                at(b, 4700, 5000);
            })).not.toContain(LockKind.Ship);
        });

        it('a respawn without a tick dead in between', () => {
            expect(after((w, _a, b) => {
                b.ship.respawnTick = w.t + 1;
                at(b, 4700, 5000);
            })).not.toContain(LockKind.Ship);
        });

        it('a leave (and a ship that comes back in its place)', () => {
            expect(after((w, _a, b) => {
                w.combat.forget(b);
                at(b, 4700, 5000);
            })).not.toContain(LockKind.Ship);
        });

        it('a stall: the ticks it skipped', () => {
            expect(after((w, _a, b) => {
                w.skipTo(w.t + 90);
                at(b, 4700, 5000);
            })).not.toContain(LockKind.Ship);
        });
    });
});
