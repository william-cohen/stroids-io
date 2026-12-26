import { describe, expect, it, vi } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, SNAPSHOT_EVERY, Threat,
    asteroidAt, createShip, isSpecial, killShip, makeField, makeNearIndex, type Point, type ShipState,
    EffectKind, INPUT_FIRE_LASER, KILL_POINTS, LASER_ACCURACY, LASER_PASS, LASER_VOLLEY_TICKS, MsgType,
    hitChance, mulberry32, rocksInTheWay, spawnShip, ShotResult, TELEGRAPH_TICKS, decodeEffect, decodeRockBroken, decodeShot, rockGone,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { ShipGrid } from '../src/ShipGrid';

interface P { id: number; ship: ShipState; visible: Set<P>; lastBits: number }

/** A ship at (x, y), alive and unprotected, facing `deg` degrees (0 is +x, clockwise on screen). */
function ship(id: number, x: number, y: number, deg = 0): P {
    const s = createShip(x, y, Math.round((deg * ANGLE_UNITS) / 360));
    return { id, ship: s, visible: new Set(), lastBits: 0 };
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
function world(players: P[], rocks = 0, random?: () => number) {
    const field = makeField(ASTEROID_SEED, rocks);
    const combat = new Combat<P>(makeNearIndex(field), random);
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

    it('a rock our bubble stopped (#112) neither spends nor restarts the charge, and the lock moves on once it breaks (#111)', () => {
        const a = ship(1, 0, 0);
        const b = ship(2, 0, 0);
        b.ship.alive = false;
        const w = world([a, b], 500);
        const { special } = rocks(w.field, 2);
        const players = new Set([a, b]);
        const sent: number[] = [];
        const toA: number[] = [];
        const send = (p: P, msg: ArrayBuffer) => { sent.push(new Uint8Array(msg)[0]); if (p === a) toA.push(new Uint8Array(msg)[0]); };
        const tracking = follow(w, a, special);
        w.runTo(2 + LOCK_TICKS, tracking);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Rock, id: special, since: 2 });
        // The bubble stops it: it breaks TELEGRAPH_TICKS on. Q is held on the full lock all the while.
        const t0 = w.t;
        w.combat.rammed(special, t0, players, send);
        expect(new Set(sent)).toEqual(new Set([MsgType.RockBroken]));
        a.lastBits = INPUT_FIRE_LASER;
        const shots = () => toA.filter((m) => m === MsgType.Shot).length;
        let lost = -1;
        for (let t = t0 + 1; t <= t0 + TELEGRAPH_TICKS + LOCK_GRACE_TICKS + 4; t++) {
            if (t % SNAPSHOT_EVERY === 0) w.runTo(t, tracking);
            w.combat.fire(players, t, send);
            const lock = w.combat.lockOf(a);
            if (lock.kind === LockKind.Rock && lock.id === special) expect(lock.since, `t ${t}`).toBe(2); // not spent, not restarted
            else if (lost < 0) lost = t;
        }
        expect(shots()).toBe(0);
        // Gone at the break, the lock lets go after its grace.
        expect(lost).toBeGreaterThan(t0 + TELEGRAPH_TICKS);
        expect(lost).toBeLessThanOrEqual(t0 + TELEGRAPH_TICKS + LOCK_GRACE_TICKS + SNAPSHOT_EVERY);
        // A ship in the arc then locks from nothing, and Q fires at it once that lock is full.
        Object.assign(b.ship, { alive: true });
        const t1 = w.t + SNAPSHOT_EVERY;
        const ahead = (t: number) => { tracking(t); placeOff(b, a, 0, 250); };
        w.runTo(t1, ahead);
        expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: 2, since: t1 });
        for (let t = t1 + 1; t <= t1 + LOCK_TICKS; t++) {
            if (t % SNAPSHOT_EVERY === 0) w.runTo(t, ahead);
            w.combat.fire(players, t, send);
            if (t < t1 + LOCK_TICKS) expect(shots(), `t ${t}`).toBe(0);
        }
        expect(shots()).toBe(1);
        expect(w.combat.lockOf(a).since).toBe(t1 + LOCK_TICKS);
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

describe('Combat: landings (#76)', () => {
    const shooter = () => ship(1, 5000, 5000);
    const sent: Array<{ to: number; type: number; msg: ArrayBuffer }> = [];
    const send = (p: P, msg: ArrayBuffer) => sent.push({ to: p.id, type: new Uint8Array(msg)[0], msg });
    const hit = (target: P) => ({ aim: { kind: LockKind.Ship, id: target.id, since: 0 }, target, result: ShotResult.Ship, struck: target.id });

    it('a bolt lands on its tick, and only on its victim; a watcher hears of it, a stranger does not', () => {
        const a = shooter();
        const b = ship(2, 5300, 5000);
        const watcher = ship(3, 6000, 6000);
        const stranger = ship(4, 9000, 9000);
        watcher.visible.add(b);
        const players = new Set([a, b, watcher, stranger]);
        const w = world([...players]);
        sent.length = 0;
        w.combat.shoot(a, hit(b), 100, players, send);
        expect(sent.filter((m) => m.type === MsgType.Shot).map((m) => m.to).sort()).toEqual([1, 2, 3]);
        expect(decodeShot(sent[0].msg)).toEqual({ shooter: 1, aimKind: LockKind.Ship, aimId: 2, result: ShotResult.Ship, struck: 2, fireTick: 100, landTick: 100 + TELEGRAPH_TICKS });
        for (let t = 101; t < 100 + TELEGRAPH_TICKS; t++) {
            w.combat.land(t);
            expect(w.combat.effectsOf(b)).toEqual([]);
        }
        w.combat.land(100 + TELEGRAPH_TICKS);
        expect(w.combat.effectsOf(b)).toEqual([{ kind: EffectKind.Bolt, value: 1 }]);
        expect(w.combat.effectsOf(a)).toEqual([]);
    });

    it('lands what a stall skipped on the first tick stepped after it', () => {
        const a = shooter();
        const b = ship(2, 5300, 5000);
        const w = world([a, b]);
        w.combat.shoot(a, hit(b), 100, new Set([a, b]), send);
        w.combat.skipped(101, 140);
        w.combat.land(115);
        expect(w.combat.effectsOf(b)).toEqual([]);
        w.combat.land(141);
        expect(w.combat.effectsOf(b)).toEqual([{ kind: EffectKind.Bolt, value: 1 }]);
    });

    it('a victim who leaves takes its landings with it; a shooter who leaves still hits', () => {
        const a = shooter();
        const b = ship(2, 5300, 5000);
        const c = ship(3, 5600, 5000);
        const w = world([a, b, c]);
        const players = new Set([a, b, c]);
        w.combat.shoot(a, hit(b), 100, players, send);
        w.combat.shoot(c, hit(a), 100, players, send);
        w.combat.forget(b);
        w.combat.forget(c);
        w.combat.land(115);
        expect(w.combat.effectsOf(b)).toEqual([]);
        expect(w.combat.effectsOf(a)).toEqual([{ kind: EffectKind.Bolt, value: 3 }]);
    });

    it('a rock already gone or taken by an earlier bolt lets the next one fly wide; a break goes to everyone', () => {
        const a = shooter();
        const b = ship(2, 5300, 5000);
        const far = ship(3, 9000, 9000);
        const w = world([a, b, far], 500);
        const players = new Set([a, b, far]);
        const rock = { aim: { kind: LockKind.Ship, id: 2, since: 0 }, target: b, result: ShotResult.Rock, struck: 42 };
        sent.length = 0;
        w.combat.shoot(a, rock, 100, players, send);
        expect(sent.filter((m) => m.type === MsgType.RockBroken).map((m) => m.to).sort()).toEqual([1, 2, 3]);
        expect(decodeRockBroken(sent.find((m) => m.type === MsgType.RockBroken)!.msg)).toEqual([{ index: 42, tick: 115 }]);
        expect(rockGone(w.field, 42, 115)).toBe(true);
        sent.length = 0;
        w.combat.shoot(a, rock, 105, players, send);
        expect(decodeShot(sent.find((m) => m.type === MsgType.Shot)!.msg)).toMatchObject({ result: ShotResult.Wide, struck: 0 });
        expect(sent.some((m) => m.type === MsgType.RockBroken)).toBe(false);
        expect(w.combat.brokenMessage(110)).toBeDefined();
        expect(decodeRockBroken(w.combat.brokenMessage(110)!)).toEqual([{ index: 42, tick: 115 }]);
    });

    it('a kill earns its shooter KILL_POINTS, telegraphed to it alone for TELEGRAPH_TICKS later', () => {
        const a = shooter();
        const b = ship(2, 5300, 5000);
        const w = world([a, b]);
        sent.length = 0;
        w.combat.killed(1, 200, new Set([a, b]), send);
        expect(sent.map((m) => m.to)).toEqual([1]);
        expect(decodeEffect(sent[0].msg)).toEqual({ tick: 200 + TELEGRAPH_TICKS, kind: EffectKind.Points, value: KILL_POINTS });
        w.combat.land(200 + TELEGRAPH_TICKS);
        expect(w.combat.effectsOf(a)).toEqual([{ kind: EffectKind.Points, value: KILL_POINTS }]);
        sent.length = 0;
        w.combat.killed(99, 200, new Set([a, b]), send); // the killer has left
        expect(sent).toEqual([]);
    });
});

describe('Combat: firing (#76)', () => {
    const shots: Array<{ to: number; shot: ReturnType<typeof decodeShot> }> = [];
    const send = (p: P, msg: ArrayBuffer) => {
        if (new Uint8Array(msg)[0] === MsgType.Shot) shots.push({ to: p.id, shot: decodeShot(msg) });
    };
    /** a holds b ahead in an empty sky, locked by tick 2 + LOCK_TICKS. */
    function duel(random: () => number = () => 0) {
        const a = ship(1, 5000, 5000);
        const b = ship(2, 5300, 5000);
        const w = world([a, b], 0, random);
        const players = new Set([a, b]);
        shots.length = 0;
        const fire = (t: number) => w.combat.fire(players, t, send);
        /** Run every tick to `until`: snapshot-tick lock updates, and firing each tick. */
        const runTo = (until: number) => {
            for (let t = w.t + 1; t <= until; t++) {
                if (t % SNAPSHOT_EVERY === 0) w.runTo(t);
                fire(t);
            }
        };
        return { a, b, w, runTo, fire, mine: () => shots.filter((x) => x.to === 1).map((x) => x.shot!) };
    }

    it('Q held fires as soon as the lock is complete, which uses it up: then every 2 s while it stays locked (#111)', () => {
        const d = duel();
        d.a.lastBits = INPUT_FIRE_LASER;
        d.runTo(2 + LOCK_TICKS - 1);
        expect(d.mine()).toEqual([]); // not locked yet
        d.runTo(2 + LOCK_TICKS);
        expect(d.mine().map((s) => s.fireTick)).toEqual([2 + LOCK_TICKS]);
        expect(d.w.combat.lockOf(d.a).since).toBe(2 + LOCK_TICKS);
        d.runTo(2 + 2 * LOCK_TICKS - 1);
        expect(d.mine().length).toBe(1);
        d.runTo(2 + 2 * LOCK_TICKS);
        expect(d.mine().map((s) => s.fireTick)).toEqual([2 + LOCK_TICKS, 2 + 2 * LOCK_TICKS]);
        // random 0: past the (no) rocks, and a hit.
        expect(d.mine()[0]).toMatchObject({ result: ShotResult.Ship, struck: 2, aimKind: LockKind.Ship, aimId: 2 });
    });

    it('without Q, or without a lock, nothing fires', () => {
        const d = duel();
        d.runTo(200);
        expect(d.mine()).toEqual([]);
        const e = duel();
        e.b.ship.x = 9000; // out of range: no lock
        e.a.lastBits = INPUT_FIRE_LASER;
        e.runTo(200);
        expect(e.mine()).toEqual([]);
    });

    it('three lasers fire three bolts 5 ticks apart, each rolled on its own, on the one lock the first used up', () => {
        let n = 0;
        const rolls = [0.1, 0.9, 0.1]; // hit, wide, hit (no rocks: one roll each)
        const d = duel(() => rolls[n++ % 3]);
        d.a.ship.lasers = 3;
        d.a.lastBits = INPUT_FIRE_LASER;
        const t0 = 2 + LOCK_TICKS;
        d.runTo(t0 + 20);
        expect(d.mine().map((s) => [s.fireTick, s.result])).toEqual([
            [t0, ShotResult.Ship], [t0 + LASER_VOLLEY_TICKS, ShotResult.Wide], [t0 + 2 * LASER_VOLLEY_TICKS, ShotResult.Ship],
        ]);
        expect(d.w.combat.lockOf(d.a).since).toBe(t0);
    });

    it('a volley stops when its target dies, and when its shooter dies', () => {
        const d = duel();
        d.a.ship.lasers = 3;
        d.a.lastBits = INPUT_FIRE_LASER;
        const t0 = 2 + LOCK_TICKS;
        d.runTo(t0);
        killShip(d.b.ship, t0 + 1);
        d.runTo(t0 + 20);
        expect(d.mine().length).toBe(1);
        // The shooter dies after its first bolt: the rest of the volley goes nowhere.
        const e = duel();
        e.a.ship.lasers = 3;
        e.a.lastBits = INPUT_FIRE_LASER;
        e.runTo(t0);
        killShip(e.a.ship, t0 + 1);
        e.runTo(t0 + 20);
        expect(e.mine().length).toBe(1);
    });

    it('rolls 0.8 × 0.65^n: hit, rock and wide rates measured for n = 0 to 3 rocks in the way', () => {
        const field = makeField(ASTEROID_SEED);
        const index = makeNearIndex(field);
        const scratch: number[] = [];
        const rand = mulberry32(11);
        const found = new Map<number, { a: P; b: P; t: number }>();
        const lineCounts = [0, 0, 0, 0];
        // Random lines of 600 inside the walls at random ticks, until each n has one.
        for (let k = 0; k < 20000 && found.size < 4 || k < 2000; k++) {
            const t = Math.floor(rand() * 1e5);
            const a = ship(1, 1000 + rand() * 8000, 1000 + rand() * 8000);
            const ang = rand() * 2 * Math.PI;
            const b = ship(2, a.ship.x + 600 * Math.cos(ang), a.ship.y + 600 * Math.sin(ang));
            const n = rocksInTheWay(index, t, a.ship.x, a.ship.y, b.ship.x, b.ship.y, scratch);
            if (k < 2000) lineCounts[Math.min(3, n)]++;
            if (n <= 3 && !found.has(n)) found.set(n, { a, b, t });
        }
        console.log(JSON.stringify({ linesAt600: { none: lineCounts[0] / 2000, one: lineCounts[1] / 2000, twoOrMore: (lineCounts[2] + lineCounts[3]) / 2000 } }));
        const table: unknown[] = [];
        for (let n = 0; n <= 3; n++) {
            const { a, b, t } = found.get(n)!;
            const combat = new Combat<P>(index, mulberry32(100 + n));
            const N = 20000;
            const got = { hit: 0, rock: 0, wide: 0 };
            for (let i = 0; i < N; i++) {
                const bolt = combat.decide(a, { kind: LockKind.Ship, id: 2, since: 0 }, b, t)!;
                got[bolt.result === ShotResult.Ship ? 'hit' : bolt.result === ShotResult.Rock ? 'rock' : 'wide']++;
            }
            const pass = LASER_PASS ** n;
            const want = { hit: hitChance(n), rock: 1 - pass, wide: pass * (1 - LASER_ACCURACY) };
            table.push({ n, measured: { hit: got.hit / N, rock: got.rock / N, wide: got.wide / N }, rule: want });
            // 20,000 rolls: 4 standard errors is under 0.015.
            expect(Math.abs(got.hit / N - want.hit)).toBeLessThan(0.015);
            expect(Math.abs(got.rock / N - want.rock)).toBeLessThan(0.015);
            expect(Math.abs(got.wide / N - want.wide)).toBeLessThan(0.015);
        }
        console.log(JSON.stringify(table));
    });

    it('a rock in the way is one whose circle comes within 80 of the line; the target rock itself is not', () => {
        const field = makeField(ASTEROID_SEED);
        const index = makeNearIndex(field);
        const p: Point = { x: 0, y: 0 };
        asteroidAt(field, 30, 500, p);
        const r = field.radius[30];
        const out: number[] = [];
        // A line passing 80 + r - 1 from the rock's centre counts it; 80 + r + 1 doesn't.
        const near = (off: number) => {
            rocksInTheWay(index, 500, p.x - 300, p.y + off, p.x + 300, p.y + off, out);
            return out.includes(30);
        };
        expect(near(80 + r - 1)).toBe(true);
        expect(near(80 + r + 1)).toBe(false);
        rocksInTheWay(index, 500, p.x - 300, p.y, p.x, p.y, out, 30);
        expect(out).not.toContain(30);
    });

    it('a rock behind the shooter is not in the way; one just past the target is', () => {
        const field = makeField(ASTEROID_SEED);
        const index = makeNearIndex(field);
        const p: Point = { x: 0, y: 0 };
        asteroidAt(field, 30, 500, p);
        const r = field.radius[30];
        const out: number[] = [];
        // Shooting away from the rock, from just in front of it: it is behind, out of the way.
        rocksInTheWay(index, 500, p.x + r + 40, p.y, p.x + r + 540, p.y, out);
        expect(out).not.toContain(30);
        // Shooting at a target just short of the rock: it is past the target, near the way.
        rocksInTheWay(index, 500, p.x - 540 - r, p.y, p.x - r - 40, p.y, out);
        expect(out).toContain(30);
    });

    it('fires only at a target in the cone: Q held waits while grace keeps a lock on one out of it', () => {
        const d = duel();
        d.a.lastBits = INPUT_FIRE_LASER;
        const t0 = 2 + LOCK_TICKS;
        d.runTo(t0 - 2);
        d.b.ship.x = 4700; // behind a, in range: out of the cone, the lock in grace (all of it)
        const back = t0 - 2 + LOCK_GRACE_TICKS;
        d.runTo(back);
        expect(d.w.combat.locked(d.a, back)).toBe(true);
        expect(d.mine()).toEqual([]);
        d.b.ship.x = 5300; // back in the cone: seen at the next update
        d.runTo(t0 + 30);
        expect(d.mine().map((s) => s.fireTick)).toEqual([back + SNAPSHOT_EVERY]);
    });

    it('a volley waits while its target is out of the cone and goes on when it is back; if the lock goes, the rest is lost', () => {
        const d = duel();
        d.a.ship.lasers = 3;
        d.a.lastBits = INPUT_FIRE_LASER;
        const t0 = 2 + LOCK_TICKS;
        d.runTo(t0);
        d.b.ship.x = 4700; // behind a, out of the cone, through the next bolt's tick (and within the grace)
        expect(LASER_VOLLEY_TICKS).toBeLessThan(LOCK_GRACE_TICKS);
        d.runTo(t0 + LOCK_GRACE_TICKS);
        expect(d.mine().map((s) => s.fireTick)).toEqual([t0]);
        d.b.ship.x = 5300; // back: seen at the next update, and the volley goes on
        d.runTo(t0 + 30);
        const next = t0 + LOCK_GRACE_TICKS + SNAPSHOT_EVERY;
        expect(d.mine().map((s) => s.fireTick)).toEqual([t0, next, next + LASER_VOLLEY_TICKS]);

        const e = duel();
        e.a.ship.lasers = 3;
        e.a.lastBits = INPUT_FIRE_LASER;
        e.runTo(t0);
        e.b.ship.x = 3000; // behind and far out of range, for good: the lock goes, and the volley with it
        e.runTo(t0 + 40);
        e.b.ship.x = 5300;
        e.runTo(t0 + 40 + LOCK_TICKS - 2); // locking again, not yet locked
        expect(e.mine().map((s) => s.fireTick)).toEqual([t0]);
    });
});
