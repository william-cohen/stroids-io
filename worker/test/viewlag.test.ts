import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, LOCK_GRACE_TICKS, LOCK_RANGE, LockKind, SNAPSHOT_EVERY, VIEW_LAG_MAX,
    asteroidAt, createShip, isSpecial, killShip, makeField, makeNearIndex, type Point, type ShipState,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { History, MAX_TICK_MOVE, VIEW_LAG_STEP } from '../src/History';
import { ShipGrid } from '../src/ShipGrid';

interface P { id: number; ship: ShipState; viewLag?: number; visible: Set<P>; lastBits: number }

/** A ship at (x, y), alive and unprotected, facing `deg` degrees (0 is +x). */
function ship(id: number, x: number, y: number, deg = 0, viewLag?: number): P {
    return { id, ship: createShip(x, y, Math.round((deg * ANGLE_UNITS) / 360)), viewLag, visible: new Set(), lastBits: 0 };
}

const face = (p: P, deg: number) => { p.ship.angle = Math.round((deg * ANGLE_UNITS) / 360); };
const at = (p: P, x: number, y: number) => { p.ship.x = x; p.ship.y = y; };

/**
 * A Combat run tick by tick as the World does: `record` every tick, `update` on snapshot ticks.
 * `each(t)` moves ships before tick t is recorded.
 */
function world(players: P[], rocks = 0) {
    const field = makeField(ASTEROID_SEED, rocks);
    const combat = new Combat<P>(makeNearIndex(field));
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
        combat, field,
        get t() { return t; },
        runTo(until: number, each?: (t: number) => void) { while (t < until) one(each); },
        /** A stall: the World skips to `tick` (no tick in between is stepped or recorded). */
        skipTo(tick: number) { t = tick - 1; },
        /** Run until `p` has no lock (at most `limit` ticks): the tick it was lost on. */
        lostAt(p: P, each?: (t: number) => void, limit = 200) {
            const end = t + limit;
            while (t < end) {
                one(each);
                if (combat.lockOf(p).kind === LockKind.None) return t;
            }
            return -1;
        },
    };
}

/** Lock a (lag `lag`) on b ahead, let a's lag settle, then fly b out of the arc sideways at 15 a tick: the tick it is lost. */
function lostAfterMove(lag: number): { moved: number; lost: number } {
    const a = ship(1, 5000, 5000, 0, lag);
    const b = ship(2, 5300, 5000);
    const w = world([a, b]);
    w.runTo(100);
    expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2 });
    expect(w.combat.history.lagOf(a)).toBe(Math.min(lag, VIEW_LAG_MAX));
    const moved = w.t + 1;
    return { moved, lost: w.lostAt(a, () => { b.ship.y += 15; }) };
}

describe('Combat: targets where the shooter saw them (#88)', () => {
    it('loses a target that left the arc its view lag later than a shooter with none (to the snapshot tick)', () => {
        const none = lostAfterMove(0);
        expect(none.lost - none.moved).toBeGreaterThan(LOCK_GRACE_TICKS);
        for (let lag = 1; lag <= VIEW_LAG_MAX; lag++) {
            const r = lostAfterMove(lag);
            // Exactly the lag for an even one; an odd one lands on the snapshot tick either side.
            const late = r.lost - r.moved - (none.lost - none.moved);
            if (lag % 2 === 0) expect(late, `lag ${lag}`).toBe(lag);
            else expect(Math.abs(late - lag), `lag ${lag}`).toBe(1);
        }
    });

    it('a bolt goes at what the screen showed: the lock\'s `seen` (#84) is judged where the screen drew the target', () => {
        /** a (lag `lag`) locked on b ahead; then b flies out of the arc sideways and back: the snapshot ticks a's lock had it seen. */
        const seenTicks = (lag: number) => {
            const a = ship(1, 5000, 5000, 0, lag);
            const b = ship(2, 5300, 5000);
            const w = world([a, b]);
            w.runTo(100);
            const lock = () => (w.combat as unknown as { locks: Map<P, { seen: boolean; kind: number }> }).locks.get(a)!;
            expect(lock().seen).toBe(true);
            const seen: number[] = [];
            // Out over 12 ticks (to y + 180, 31° off the nose), then straight back.
            w.runTo(130, (t) => {
                b.ship.y += t <= 112 ? 15 : -15;
                if (t % SNAPSHOT_EVERY === 1 && lock().seen) seen.push(t - 1);
            });
            return { seen, kind: lock().kind };
        };
        const none = seenTicks(0);
        const lagged = seenTicks(10);
        // Both hold the lock through the short excursion; the lagged one sees b go and come back 10 ticks later.
        expect(none.kind).toBe(LockKind.Ship);
        expect(lagged.kind).toBe(LockKind.Ship);
        const gone = (xs: number[]) => { for (let t = 102; t <= 128; t += SNAPSHOT_EVERY) if (!xs.includes(t)) return t; return -1; };
        const firstOut = gone(none.seen);
        expect(firstOut).toBeGreaterThan(102);
        expect(gone(lagged.seen)).toBe(firstOut + 10);
        const back = (xs: number[], from: number) => xs.find((t) => t > from) ?? -1;
        expect(back(none.seen, firstOut)).toBeGreaterThan(firstOut);
        expect(back(lagged.seen, firstOut + 10)).toBe(back(none.seen, firstOut) + 10);
    });

    it('tests a rock where it is now, whatever the lag: the screen draws rocks at its predicted tick, not in the past', () => {
        // Rocks are a function of the tick, and the client draws them at its predicted tick, the server's
        // "now" (only other ships are drawn in the past). So a rock in the arc now locks at any lag, and one
        // that is in the arc only where it was VIEW_LAG_MAX ticks ago never does. Bots (lag 0) are the same.
        const back = VIEW_LAG_MAX;
        const run = (lag: number, inNow: boolean) => {
            const a = ship(1, 0, 0, 0, lag);
            const w = world([a], 500);
            const p: Point = { x: 0, y: 0 }, q: Point = { x: 0, y: 0 };
            let rock = -1;
            for (let i = 0; i < w.field.count && rock < 0; i++) {
                asteroidAt(w.field, i, 100, p);
                asteroidAt(w.field, i, 100 - back, q);
                if (isSpecial(i) && p.x > 2000 && p.x < 8000 && p.y > 2000 && p.y < 8000 && Math.hypot(p.x - q.x, p.y - q.y) > 10) rock = i;
            }
            expect(rock).toBeGreaterThanOrEqual(0);
            // Each tick: a sits 100 from the rock, square to its flight, its nose 25 degrees off the rock
            // now and so (the rock having flown at least 10 since) over 30 off where it was `back` ago; or the other way about.
            const place = (t: number) => {
                asteroidAt(w.field, rock, t, p);
                asteroidAt(w.field, rock, t - back, q);
                const vx = p.x - q.x, vy = p.y - q.y, v = Math.hypot(vx, vy);
                const nx = -vy / v, ny = vx / v;
                a.ship.x = Math.fround(p.x + 100 * nx);
                a.ship.y = Math.fround(p.y + 100 * ny);
                const toNow = Math.atan2(p.y - a.ship.y, p.x - a.ship.x), toThen = Math.atan2(q.y - a.ship.y, q.x - a.ship.x);
                // Turn 25 degrees from one of them, away from the other.
                const from = inNow ? toNow : toThen, other = inNow ? toThen : toNow;
                const side = Math.sin(other - from) > 0 ? -1 : 1;
                a.ship.angle = (Math.round(((from + side * (25 * Math.PI) / 180) * ANGLE_UNITS) / (2 * Math.PI)) % ANGLE_UNITS + ANGLE_UNITS) % ANGLE_UNITS;
            };
            w.runTo(100, place);
            return { lock: w.combat.lockOf(a), lag: w.combat.history.lagOf(a), rock };
        };
        for (const lag of [0, VIEW_LAG_MAX]) {
            const now = run(lag, true);
            expect(now.lag).toBe(lag);
            expect(now.lock).toMatchObject({ kind: LockKind.Rock, id: now.rock });
            expect(run(lag, false).lock.kind).toBe(LockKind.None);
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
            // Until tick 92, c is 20° off a's nose (once it turns) and b on it; then they swap places over
            // the 10 ticks to 102, 10.4 a tick, and a turns to face them at 101.
            w.runTo(92);
            const b0 = { ...b.ship }, c0 = { ...c.ship };
            w.runTo(102, (t) => {
                const u = (t - 92) / 10;
                at(b, b0.x + (c0.x - b0.x) * u, b0.y + (c0.y - b0.y) * u);
                at(c, c0.x + (b0.x - c0.x) * u, c0.y + (b0.y - c0.y) * u);
                if (t === 101) face(a, 0);
            });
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
            // b flies from `from` to `to` over ticks 93 to 102; a turns to face it at 101 and looks at 102.
            w.runTo(102, (t) => {
                if (t > 92) at(b, 5000 + from + ((to - from) * (t - 92)) / 10, 5000);
                if (t === 101) face(a, 0);
            });
            return w.combat.lockOf(a).kind;
        };
        // 10 ticks of lag: the grid must reach past LOCK_RANGE to find a ship once at 590, now 18 a tick further.
        const far = 590 + 10 * 18;
        expect(far).toBeGreaterThan(LOCK_RANGE + 2 * MAX_TICK_MOVE);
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
        const after = (event: (w: ReturnType<typeof world>, a: P, b: P) => void, fly?: (b: P) => void) => {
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
            w.runTo(end, (t) => {
                fly?.(b);
                if (t % SNAPSHOT_EVERY === 1) kinds.push(w.combat.lockOf(a).kind); // the last update's
            });
            return kinds;
        };

        it('nothing happened (the control): b flies out of the arc, the screen still shows it ahead, so a locks it', () => {
            expect(after(() => {}, (b) => { b.ship.y += 17; })).toContain(LockKind.Ship);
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

describe('History: runs (#88)', () => {
    /** b flies along x at `speed` a tick from tick 1 to 30, recorded each tick; `at` asks for 15 back. */
    const fly = (speed: number, event?: (t: number, b: P) => void) => {
        const h = new History<P>();
        const b = ship(2, 5000, 5000);
        for (let t = 1; t <= 30; t++) {
            b.ship.x = 5000 + speed * t;
            event?.(t, b);
            h.record([b], t);
        }
        return h.at(b, 15, 30, { x: 0, y: 0 }).x;
    };

    it('gives where a ship was, as far back as asked', () => {
        expect(fly(10)).toBe(5000 + 10 * 15);
        // Flat out (17.1 a tick) is a move, not a jump.
        expect(fly(17.2)).toBeCloseTo(5000 + 17.2 * 15, 3);
    });

    it('starts a new run on a respawn, even where it was', () => {
        expect(fly(10, (t, b) => { if (t === 25) b.ship.respawnTick = 25; })).toBe(5000 + 10 * 25);
    });

    it('starts a new run on a jump further than a ship can fly in a tick', () => {
        expect(fly(10, (t, b) => { if (t >= 25) b.ship.x += MAX_TICK_MOVE + 1; })).toBe(5000 + 10 * 25 + MAX_TICK_MOVE + 1);
    });

    it('starts a new run after a gap (a stall), and none from before a death', () => {
        const h = new History<P>();
        const b = ship(2, 5000, 5000);
        for (const t of [1, 2, 3, 4, 5, 20, 21, 22, 23]) { b.ship.x = 5000 + t; h.record([b], t); }
        expect(h.at(b, 15, 23, { x: 0, y: 0 }).x).toBe(5020);
        killShip(b.ship, 24);
        h.record([b], 24);
        b.ship.alive = true;
        for (const t of [25, 26]) { b.ship.x = 5000 + t; h.record([b], t); }
        expect(h.at(b, 15, 26, { x: 0, y: 0 }).x).toBe(5025);
    });
});

