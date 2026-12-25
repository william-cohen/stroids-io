import { describe, expect, it, vi } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, SNAPSHOT_EVERY, Threat,
    asteroidAt, createShip, isSpecial, killShip, makeField, makeNearIndex, type Point, type ShipState,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { ShipGrid } from '../src/ShipGrid';

interface P { id: number; ship: ShipState }

/** A ship at (x, y), alive and unprotected, facing `deg` degrees (0 is +x, clockwise on screen). */
function ship(id: number, x: number, y: number, deg = 0): P {
    const s = createShip(x, y, Math.round((deg * ANGLE_UNITS) / 360));
    return { id, ship: s };
}

/** Put `p` `dist` from `from`, `deg` degrees off `from`'s nose. */
function placeOff(p: P, from: P, deg: number, dist: number): void {
    const a = (from.ship.angle * 2 * Math.PI) / ANGLE_UNITS + (deg * Math.PI) / 180;
    p.ship.x = Math.fround(from.ship.x + dist * Math.cos(a));
    p.ship.y = Math.fround(from.ship.y + dist * Math.sin(a));
}

/** Point `p`'s nose at (x, y), as near as binary angles go. */
function aimAt(p: P, x: number, y: number): void {
    const a = Math.atan2(y - p.ship.y, x - p.ship.x);
    p.ship.angle = ((Math.round((a * ANGLE_UNITS) / (2 * Math.PI)) % ANGLE_UNITS) + ANGLE_UNITS) % ANGLE_UNITS;
}

/** A Combat over `field` (none: an empty sky), and a way to run its snapshot-tick updates. */
function world(players: P[], rocks = 0) {
    const field = makeField(ASTEROID_SEED, rocks);
    const combat = new Combat<P>(makeNearIndex(field));
    const grid = new ShipGrid<P>();
    let t = 0;
    return {
        combat, field,
        get t() { return t; },
        /** Run snapshot ticks until `until` (inclusive), calling `each` before every update. */
        runTo(until: number, each?: (t: number) => void) {
            while (t + SNAPSHOT_EVERY <= until) {
                t += SNAPSHOT_EVERY;
                each?.(t);
                grid.build(players);
                combat.update(players, grid, t);
            }
        },
        skipTo(tick: number) { t = tick - SNAPSHOT_EVERY; },
    };
}

describe('Combat: the lock', () => {
    it('locks a ship held ahead for 2 s, and warns it: locking, then locked', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 5300, 5000);
        const w = world([a, b]);
        w.runTo(2);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: 2 });
        expect(w.combat.threat(a, b, 2)).toBe(Threat.Locking);
        w.runTo(2 + LOCK_TICKS - SNAPSHOT_EVERY);
        expect(w.combat.locked(a, w.t)).toBe(false);
        expect(w.combat.threat(a, b, w.t)).toBe(Threat.Locking);
        w.runTo(2 + LOCK_TICKS);
        expect(w.combat.locked(a, w.t)).toBe(true);
        expect(w.combat.threat(a, b, w.t)).toBe(Threat.Locked);
        // b faces away from a, so it locks nothing, and a is told nothing.
        expect(w.combat.lockOf(b).kind).toBe(LockKind.None);
        expect(w.combat.threat(b, a, w.t)).toBe(Threat.None);
    });

    it('has a 60° arc: 29.5° off the nose locks, 30.5° does not, either side', () => {
        for (const [deg, kind] of [[29.5, LockKind.Ship], [-29.5, LockKind.Ship], [30.5, LockKind.None], [-30.5, LockKind.None]] as const) {
            const a = ship(1, 5000, 5000, 77);
            const b = ship(2, 0, 0);
            placeOff(b, a, deg, 400);
            const w = world([a, b]);
            w.runTo(2);
            expect(w.combat.lockOf(a).kind, `${deg}°`).toBe(kind);
        }
    });

    it('has a range of 600, centre to centre', () => {
        for (const [dist, kind] of [[LOCK_RANGE - 1, LockKind.Ship], [LOCK_RANGE + 1, LockKind.None]] as const) {
            const a = ship(1, 5000, 5000, 200);
            const b = ship(2, 0, 0);
            placeOff(b, a, 0, dist);
            const w = world([a, b]);
            w.runTo(2);
            expect(w.combat.lockOf(a).kind, `${dist}`).toBe(kind);
        }
    });

    it('picks the ship nearest the nose, not the nearest ship', () => {
        const a = ship(1, 5000, 5000);
        const near = ship(2, 0, 0);
        const ahead = ship(3, 0, 0);
        placeOff(near, a, 20, 150);
        placeOff(ahead, a, 4, 550);
        const w = world([a, near, ahead]);
        w.runTo(2);
        expect(w.combat.lockOf(a).id).toBe(3);
    });

    it('keeps the ship it has while it stays valid, even when another comes nearer the nose', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        const c = ship(3, 0, 0);
        placeOff(b, a, 20, 300);
        placeOff(c, a, 60, 300);
        const w = world([a, b, c]);
        w.runTo(10);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: 2 });
        placeOff(c, a, 0, 300);
        w.runTo(2 + LOCK_TICKS);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: 2 });
        expect(w.combat.locked(a, w.t)).toBe(true);
        expect(w.combat.threat(a, c, w.t)).toBe(Threat.None);
    });

    it('keeps the lock through LOCK_GRACE_TICKS out of the arc, and loses it after', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        placeOff(b, a, 0, 300);
        const w = world([a, b]);
        w.runTo(20);
        // Out of the arc from tick 22: last seen on 20.
        placeOff(b, a, 45, 300);
        w.runTo(20 + LOCK_GRACE_TICKS);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: 2 });
        // Back within grace: the lock carries on as if it had never left.
        placeOff(b, a, 0, 300);
        w.runTo(40);
        placeOff(b, a, 0, LOCK_RANGE + 50); // out of range this time
        w.runTo(40 + LOCK_GRACE_TICKS);
        expect(w.combat.lockOf(a).since).toBe(2);
        w.runTo(40 + LOCK_GRACE_TICKS + SNAPSHOT_EVERY);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        // Back again: a new lock, from zero.
        placeOff(b, a, 0, 300);
        const back = w.t + SNAPSHOT_EVERY;
        w.runTo(back + 10);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: back });
        expect(w.combat.locked(a, back + LOCK_TICKS - 1)).toBe(false);
    });

    it('loses a target that dies or is protected at once, and a dead or protected ship locks nothing', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        placeOff(b, a, 0, 300);
        const w = world([a, b]);
        w.runTo(70);
        expect(w.combat.locked(a, 70)).toBe(true);
        killShip(b.ship, 71);
        w.runTo(72);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        // Respawned: protected until its first thrust (and a second after), and so not lockable.
        Object.assign(b.ship, { alive: true, shielded: true });
        placeOff(b, a, 0, 300);
        w.runTo(100);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        b.ship.shielded = false;
        w.runTo(102);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: 102 });
        // Protected mid-lock (it can't happen in the game, but the rule is "at once").
        b.ship.shielded = true;
        w.runTo(104);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        b.ship.shielded = false;
        // The shooter dead, then protected: no lock either way.
        w.runTo(110);
        killShip(a.ship, 111);
        w.runTo(112);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        Object.assign(a.ship, { alive: true, shielded: true });
        w.runTo(130);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        expect(w.combat.threat(a, b, 130)).toBe(Threat.None);
    });

    it('drops a lock on a player who leaves, at once', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        placeOff(b, a, 0, 300);
        const players = [a, b];
        const w = world(players);
        w.runTo(30);
        w.combat.forget(b);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
        players.pop();
        w.runTo(32);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
    });

    it('a stall neither moves since nor eats the grace: the countdown a victim saw stays exact', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        placeOff(b, a, 0, 300);
        const w = world([a, b]);
        w.runTo(40);
        // The World skips 300 ticks: the lock's start doesn't move, so it is complete after.
        w.skipTo(40 + 300);
        w.runTo(40 + 300);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, since: 2 });
        expect(w.combat.locked(a, w.t)).toBe(true);
        // In grace when the stall comes: still in grace after it (away counts updates, not ticks).
        placeOff(b, a, 90, 300);
        w.runTo(w.t + 4);
        w.skipTo(w.t + 200);
        w.runTo(w.t + SNAPSHOT_EVERY);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, since: 2 });
    });

    it('can\'t be held by a target that is out of the arc more than it is in, however short each absence', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        const w = world([a, b]);
        // Seen one snapshot in four: no single gap (6 ticks) is past the grace.
        expect(3 * SNAPSHOT_EVERY).toBeLessThanOrEqual(LOCK_GRACE_TICKS);
        w.runTo(LOCK_TICKS * 2, (t) => placeOff(b, a, (t / SNAPSHOT_EVERY) % 4 === 1 ? 0 : 45, 300));
        expect(w.combat.locked(a, w.t)).toBe(false);
        // In two of every three snapshots: that wobble is forgiven, and the lock completes.
        const w2 = world([a, b]);
        w2.runTo(2 + LOCK_TICKS, (t) => placeOff(b, a, (t / SNAPSHOT_EVERY) % 3 === 2 ? 45 : 0, 300));
        expect(w2.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, since: 2 });
        expect(w2.combat.locked(a, w2.t)).toBe(true);
    });

    it('one long absence loses the lock exactly as a gap would: after LOCK_GRACE_TICKS, at the next update', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        placeOff(b, a, 0, 300);
        const w = world([a, b]);
        w.runTo(30);
        placeOff(b, a, 45, 300);
        w.runTo(30 + LOCK_GRACE_TICKS);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.Ship);
        w.runTo(30 + LOCK_GRACE_TICKS + SNAPSHOT_EVERY);
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
    });

    it('one ship with a non-finite position loses its own lock and stops nobody else\'s', () => {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 0, 0);
        const bad = ship(3, 5100, 5000);
        placeOff(b, a, 0, 300);
        const players = [bad, a, b];
        const w = world(players, 500);
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        bad.ship.x = NaN;
        w.runTo(10);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2 });
        expect(w.combat.lockOf(bad).kind).toBe(LockKind.None);
        expect(w.combat.stats.lockErrors).toBe(5);
        err.mockRestore();
    });
});

describe('Combat: special rocks', () => {
    /** A special rock (and a plain one) well inside the walls at `tick`. */
    function rocks(field: ReturnType<typeof makeField>, tick: number) {
        const p: Point = { x: 0, y: 0 };
        let special = -1;
        let plain = -1;
        for (let i = 0; i < field.count && (special < 0 || plain < 0); i++) {
            asteroidAt(field, i, tick, p);
            if (p.x < 2000 || p.x > 8000 || p.y < 2000 || p.y > 8000) continue;
            if (isSpecial(i) && special < 0) special = i;
            if (!isSpecial(i) && plain < 0) plain = i;
        }
        return { special, plain };
    }

    /** Fly `a` along 300 behind rock `i`, nose on it, every snapshot tick. */
    function follow(w: ReturnType<typeof world>, a: P, i: number, off = 0) {
        const p: Point = { x: 0, y: 0 };
        return (t: number) => {
            asteroidAt(w.field, i, t, p);
            a.ship.x = Math.fround(p.x - 300);
            a.ship.y = Math.fround(p.y + off);
            aimAt(a, p.x, p.y);
        };
    }

    it('locks only special rocks, and a ship coming into the arc takes over, even from a finished lock', () => {
        const a = ship(1, 0, 0);
        const b = ship(2, 0, 0);
        b.ship.alive = false; // not in play yet
        const w = world([a, b], 500);
        const { special, plain } = rocks(w.field, 2);
        expect(isSpecial(special) && !isSpecial(plain)).toBe(true);

        // A plain rock dead ahead is no target (if a special one is in the arc too, it isn't this one).
        w.runTo(2, follow(w, a, plain));
        const onPlain = w.combat.lockOf(a);
        expect(onPlain.kind === LockKind.None || (onPlain.kind === LockKind.Rock && onPlain.id !== plain)).toBe(true);

        const w2 = world([a, b], 500);
        w2.runTo(2 + LOCK_TICKS, follow(w2, a, special));
        expect(w2.combat.lockOf(a)).toMatchObject({ kind: LockKind.Rock, id: special, since: 2 });
        expect(w2.combat.locked(a, w2.t)).toBe(true);

        const tracking = follow(w2, a, special);
        w2.runTo(w2.t + SNAPSHOT_EVERY, (t) => {
            tracking(t);
            Object.assign(b.ship, { alive: true });
            placeOff(b, a, 25, 500);
        });
        expect(w2.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: w2.t });
    });

    it("can't lock a special rock outside the walls", () => {
        const field = makeField(ASTEROID_SEED);
        const p: Point = { x: 0, y: 0 };
        // A special rock just past the left wall, with no other special rock in front of a ship at the wall.
        let found: { i: number; t: number } | undefined;
        for (let t = 2; t < 20_000 && !found; t += 2) {
            for (let i = 0; i < field.count; i += 6) {
                asteroidAt(field, i, t, p);
                if (p.x > -300 && p.x < -100 && p.y > 1000 && p.y < 9000) {
                    found = { i, t };
                    break;
                }
            }
        }
        expect(found).toBeDefined();
        asteroidAt(field, found!.i, found!.t, p);
        const a = ship(1, 0, Math.fround(p.y), 180);
        const w = world([a], 500);
        w.skipTo(found!.t);
        w.runTo(found!.t);
        // Facing out through the wall, everything in the arc is outside it: nothing to lock.
        expect(w.combat.lockOf(a).kind).toBe(LockKind.None);
    });
});
