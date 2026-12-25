import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, DropKind, EffectKind, RESPAWN_TICKS, INPUT_FIRE_MISSILE, INPUT_LEFT, INPUT_THRUST, LOCK_TICKS, LifeEvent, MISSILE_COOLDOWN_TICKS,
    MISSILE_LIFE_TICKS, MISSILE_RADIUS, MISSILE_SPEED, MissileEnd, MsgType, SHIP_RADIUS, SNAPSHOT_EVERY, TELEGRAPH_TICKS,
    asteroidAt, createShip, isSpecial, decodeMissileGone, decodeRockBroken, makeField, makeNearIndex, rockGone, stepPlayer, sweepFirst,
    type MissileGone, type Point, type ShipState,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { Drops } from '../src/Drops';
import { Missiles } from '../src/Missiles';
import { ShipGrid } from '../src/ShipGrid';

interface P { id: number; ship: ShipState; visible: Set<P>; lastBits: number; bits: (t: number, p: P) => number }

function ship(id: number, x: number, y: number, deg = 0, bits: P['bits'] = () => 0): P {
    const s = createShip(x, y, Math.round((deg * ANGLE_UNITS) / 360));
    return { id, ship: s, visible: new Set(), lastBits: 0, bits };
}

/**
 * The World's tick loop in small: land, step every ship, fire lasers (not here), fly missiles, fire
 * missiles, and the lock on snapshot ticks. `rocks` asteroids from ASTEROID_SEED (0: an empty sky).
 */
function world(players: P[], rocks = 0) {
    const field = makeField(ASTEROID_SEED, rocks);
    const index = makeNearIndex(field);
    const combat = new Combat<P>(index);
    const missiles = new Missiles<P>(index, combat);
    const drops = new Drops<P>(combat, { rand: () => 0.5 });
    combat.onRockBreak = (i, landTick, everyone, out) => { drops.fromRock(field, i, landTick, everyone, out); };
    const grid = new ShipGrid<P>();
    const all = new Set(players);
    const sent: Array<{ to: P; t: number; type: number; msg: ArrayBuffer }> = [];
    const events: Array<{ p: P; t: number; e: LifeEvent }> = [];
    let t = 0;
    const w = {
        combat, missiles, drops, field, index, sent, events, all,
        get t() { return t; },
        step() {
            t++;
            combat.land(t);
            for (const p of all) {
                p.lastBits = p.bits(t, p);
                const e = stepPlayer(p.ship, p.lastBits, t, index, p.id, combat.effectsOf(p));
                if (e !== LifeEvent.None) events.push({ p, t, e });
            }
            const send = (to: P, msg: ArrayBuffer) => sent.push({ to, t, type: new Uint8Array(msg)[0], msg });
            drops.step(t, all, send);
            missiles.step(all, t, send);
            missiles.fire(all, t);
            if (t % SNAPSHOT_EVERY === 0) {
                grid.build([...all]);
                combat.update(all, grid, t);
            }
        },
        run(ticks: number, until?: () => boolean) {
            for (let i = 0; i < ticks; i++) {
                w.step();
                if (until?.()) return;
            }
        },
        /** How each missile ended, once each (every recipient gets its own copy). */
        gone(): MissileGone[] {
            const out = new Map<number, MissileGone>();
            for (const s of sent) if (s.type === MsgType.MissileGone) out.set(decodeMissileGone(s.msg)!.id, decodeMissileGone(s.msg)!);
            return [...out.values()];
        },
        leave(p: P) {
            all.delete(p);
            combat.forget(p);
            missiles.forget(p);
        },
    };
    return w;
}

const fireHeld = () => INPUT_FIRE_MISSILE;
/** Thrust one tick in three: cruising at about a third of top speed, slower than a missile. */
const cruise = (t: number) => (t % 3 === 0 ? INPUT_THRUST : 0);
/** Hold E from tick `from` on. */
const fireFrom = (from: number) => (t: number) => (t >= from ? INPUT_FIRE_MISSILE : 0);

/** A shooter with the launcher at (x, y) facing `deg`, holding E from `from`. */
function shooter(x: number, y: number, deg = 0, from = 0): P {
    const a = ship(1, x, y, deg, fireFrom(from));
    a.ship.missile = true;
    return a;
}

describe('Missiles: firing', () => {
    it('fires on E with the launcher and a complete lock on a ship, then not for 13 s', () => {
        const a = shooter(5000, 5000);
        const b = ship(2, 5500, 5000);
        const w = world([a, b]);
        w.run(LOCK_TICKS);
        expect(w.missiles.stats.fired).toBe(0);
        w.run(2 * SNAPSHOT_EVERY);
        expect(w.missiles.stats.fired).toBe(1);
        const fireTick = w.missiles.missileReady(a) - MISSILE_COOLDOWN_TICKS;
        expect(fireTick).toBe(2 + LOCK_TICKS);
        // E is still held; the target lives on (far ahead of a missile it can't outrun forever), and nothing else goes.
        w.leave(b);
        // Off the line the first missile flies on, still in the arc.
        const c = ship(3, 5470, 5171);
        w.all.add(c);
        w.run(MISSILE_COOLDOWN_TICKS - 2 * SNAPSHOT_EVERY - 2);
        expect(w.missiles.stats.fired).toBe(1);
        w.run(2 * SNAPSHOT_EVERY);
        expect(w.missiles.stats.fired).toBe(2);
    });

    it('fires only at a target seen in the cone: a lock held by grace waits for it to come back, as a bolt does', () => {
        let pressing = false;
        const a = shooter(5000, 5000);
        a.bits = () => (pressing ? INPUT_FIRE_MISSILE : 0);
        const b = ship(2, 5400, 5000);
        const w = world([a, b]);
        w.run(LOCK_TICKS + 2 * SNAPSHOT_EVERY);
        expect(w.combat.locked(a, w.t)).toBe(true);
        // Out of the arc, still in range: once a lock update has seen it go, grace holds the lock and E held fires nothing.
        b.ship.y = 5400; b.ship.x = 5000;
        w.run(SNAPSHOT_EVERY);
        pressing = true;
        w.run(2 * SNAPSHOT_EVERY);
        expect(w.combat.locked(a, w.t)).toBe(true);
        expect(w.combat.seen(a)).toBe(false);
        expect(w.missiles.stats.fired).toBe(0);
        // Back in the cone: it goes at the next lock update.
        b.ship.x = 5400; b.ship.y = 5000;
        w.run(2 * SNAPSHOT_EVERY);
        expect(w.combat.seen(a)).toBe(true);
        expect(w.missiles.stats.fired).toBe(1);
    });

    it('a launcher picked up from a drop (#77) fires once it lands, and is lost with the life', () => {
        const a = ship(1, 5000, 5000, 0, fireHeld);
        const b = ship(2, 5450, 5000);
        const w = world([a, b]);
        w.run(2);
        w.drops.make(DropKind.Missile, 5000, 5000, w.t + 1, w.all, () => {});
        w.run(LOCK_TICKS + 2 * SNAPSHOT_EVERY, () => w.missiles.stats.fired > 0);
        const fired = w.t;
        expect(w.missiles.stats.fired).toBe(1);
        expect(a.ship.missile).toBe(true);
        // Claimed on tick 3, it lands on 18; E held fires when the lock (from the update on tick 2) completes.
        expect(fired).toBe(2 + LOCK_TICKS);
        // Killed: it respawns bare, and E held fires nothing however long it waits.
        w.combat.strike(a, w.t + 1, { kind: EffectKind.Bolt, value: b.id });
        w.run(2);
        expect(a.ship.alive).toBe(false);
        w.run(RESPAWN_TICKS + LOCK_TICKS + MISSILE_COOLDOWN_TICKS);
        expect(a.ship.alive).toBe(true);
        expect(a.ship.missile).toBe(false);
        expect(w.missiles.stats.fired).toBe(1);
    });

    it('fires nothing without the launcher, without a lock, or while spawn-protected', () => {
        const bare = ship(1, 5000, 5000, 0, fireHeld);
        const w1 = world([bare, ship(2, 5400, 5000)]);
        w1.run(LOCK_TICKS + 10);
        expect(w1.missiles.stats.fired).toBe(0);

        // Facing away: no lock.
        const away = shooter(5000, 5000, 180);
        const w2 = world([away, ship(2, 5400, 5000)]);
        w2.run(LOCK_TICKS + 10);
        expect(w2.missiles.stats.fired).toBe(0);

        const shielded = shooter(5000, 5000);
        shielded.ship.shielded = true;
        const w3 = world([shielded, ship(2, 5400, 5000)]);
        w3.run(LOCK_TICKS + 10);
        expect(w3.missiles.stats.fired).toBe(0);
    });

    it('is ready again at a new life, and when the launcher is picked up', () => {
        const a = shooter(5000, 5000);
        const b = ship(2, 5590, 5000);
        const w = world([a, b]);
        w.run(LOCK_TICKS + 4);
        expect(w.missiles.stats.fired).toBe(1);
        expect(w.missiles.missileReady(a)).toBeGreaterThan(w.t);
        // A new life (as spawnShip does): ready at once.
        a.ship.respawnTick = w.t;
        expect(w.missiles.missileReady(a)).toBe(0);
    });
});

describe('Missiles: flight', () => {
    it('starts ahead of the nose, flies 14 a tick and turns at most 3.5° a tick toward its target', () => {
        const a = shooter(5000, 5000);
        // The target sits 25° off the nose, inside the arc, and doesn't move.
        const b = ship(2, 5000 + 500 * Math.cos(25 * Math.PI / 180), 5000 + 500 * Math.sin(25 * Math.PI / 180));
        const w = world([a, b]);
        w.run(LOCK_TICKS + 2 * SNAPSHOT_EVERY, () => w.missiles.count > 0);
        const m = w.missiles.all()[0];
        expect(Math.hypot(m.x - a.ship.x, m.y - a.ship.y)).toBeCloseTo(SHIP_RADIUS + MISSILE_RADIUS + 4, 3);
        let last = { x: m.x, y: m.y, angle: m.angle };
        const turns: number[] = [];
        for (let i = 0; i < 20 && w.missiles.count; i++) {
            w.step();
            const now = w.missiles.all()[0];
            if (!now) break;
            expect(Math.hypot(now.x - last.x, now.y - last.y)).toBeCloseTo(MISSILE_SPEED, 2);
            turns.push(((now.angle - last.angle + ANGLE_UNITS / 2) & (ANGLE_UNITS - 1)) - ANGLE_UNITS / 2);
            last = { x: now.x, y: now.y, angle: now.angle };
        }
        expect(Math.max(...turns.map(Math.abs))).toBe(Math.round(3.5 / 360 * ANGLE_UNITS));
        expect(turns[0]).toBeGreaterThan(0); // toward the target, clockwise on screen
    });

    it('hits a ship holding course, which dies on the next tick, credited to the shooter', () => {
        const a = shooter(5000, 5000);
        const b = ship(2, 5500, 5000, 90, cruise);
        const w = world([a, b]);
        w.run(LOCK_TICKS + 4 + MISSILE_LIFE_TICKS, () => w.events.length > 0);
        const gone = w.gone();
        expect(gone).toHaveLength(1);
        expect(gone[0]).toMatchObject({ why: MissileEnd.Ship, struck: 2 });
        expect(w.events[0]).toMatchObject({ p: b, e: LifeEvent.Killed, t: gone[0].tick + 1 });
    });

    it('kills straight through a bubble (a Pierce, not a Bolt)', () => {
        const a = shooter(5000, 5000);
        const b = ship(2, 5400, 5000);
        b.ship.bubble = true;
        b.ship.bubbleReadyTick = 0;
        const w = world([a, b]);
        const strikes: unknown[] = [];
        const strike = w.combat.strike.bind(w.combat);
        w.combat.strike = (p, tick, e) => { strikes.push(e); strike(p, tick, e); };
        w.run(LOCK_TICKS + 200, () => w.events.length > 0);
        expect(strikes).toEqual([{ kind: EffectKind.Pierce, value: 1 }]);
        expect(w.events[0]).toMatchObject({ p: b, e: LifeEvent.Killed });
        expect(b.ship.alive).toBe(false);
    });

    it('never tunnels: a head-on pass at the largest closing speed still hits', () => {
        // Closing at the missile's 12 plus a ship's top speed, and far beyond (a ship knocked to 60 a tick).
        for (const closing of [MISSILE_SPEED + 17.2, MISSILE_SPEED + 60]) {
            const v = closing - MISSILE_SPEED;
            // Missile at x = 0 flying +x, ship ahead flying -x, the gap at the start of the tick just over
            // the reach, and the whole crossing inside one tick.
            const reach = SHIP_RADIUS + MISSILE_RADIUS;
            const gap = reach + closing / 2;
            const u = sweepFirst(-gap, 0, -gap + closing, 0, reach);
            expect(u, `closing ${closing}`).toBeGreaterThan(0);
            expect(u).toBeLessThan(1);
            expect(-gap + closing * u).toBeCloseTo(-reach, 6);
            // and the point test at either end of the tick sees nothing:
            expect(Math.abs(-gap)).toBeGreaterThan(reach);
            expect(Math.abs(-gap + closing) > reach || v > 0).toBe(true);
        }
        // Through a ship's middle in one tick: in at the start, out past it at the end.
        expect(sweepFirst(-40, 0, 40, 0, SHIP_RADIUS + MISSILE_RADIUS)).toBeCloseTo((40 - 26) / 80, 9);
        // A miss stays a miss.
        expect(sweepFirst(-40, 30, 40, 30, SHIP_RADIUS + MISSILE_RADIUS)).toBe(-1);
    });

    it('never tunnels in the world: a ship flying head-on at top speed is hit, whatever the phase', () => {
        for (let offset = 0; offset < 12; offset += 1.5) {
            const a = shooter(3000, 5000);
            // b faces a and flies at it flat out once a has fired.
            const b = ship(2, 3580 + offset, 5000, 180);
            const w = world([a, b]);
            b.bits = (t) => (w.missiles.stats.fired ? INPUT_THRUST : 0);
            w.run(LOCK_TICKS + 200, () => w.events.length > 0);
            expect(w.gone()[0], `offset ${offset}`).toMatchObject({ why: MissileEnd.Ship, struck: 2 });
        }
    });

    it('can be outrun: a ship fleeing flat out from 590 away gets away, and it fizzles at 5 s', () => {
        const a = shooter(2000, 5000);
        const b = ship(2, 2590, 5000);
        const w = world([a, b]);
        b.bits = () => (w.missiles.stats.fired ? INPUT_THRUST : 0);
        w.run(LOCK_TICKS + 4 + MISSILE_LIFE_TICKS + 2);
        expect(b.ship.alive).toBe(true);
        const gone = w.gone();
        expect(gone).toHaveLength(1);
        expect(gone[0].why).toBe(MissileEnd.Expired);
        expect(gone[0].tick - (w.missiles.missileReady(a) - MISSILE_COOLDOWN_TICKS)).toBe(MISSILE_LIFE_TICKS);
    });

    it('keeps chasing when the shooter loses the lock or leaves', () => {
        // The shooter turns away at once after firing, then leaves.
        const a = shooter(5000, 5000);
        const b = ship(2, 5500, 5000, 90, cruise);
        const w = world([a, b]);
        a.bits = (t) => (w.missiles.stats.fired ? INPUT_LEFT : INPUT_FIRE_MISSILE);
        w.run(LOCK_TICKS + 10, () => w.missiles.stats.fired > 0);
        w.run(10);
        w.leave(a);
        w.run(MISSILE_LIFE_TICKS, () => w.events.length > 0);
        expect(w.gone()[0]).toMatchObject({ why: MissileEnd.Ship, struck: 2 });
        // The Pierce still names the shooter who left: no points for anyone.
        expect(w.events[0]).toMatchObject({ p: b, e: LifeEvent.Killed });
    });

    it('flies straight on when its target dies or leaves', () => {
        for (const how of ['dies', 'leaves'] as const) {
            const a = shooter(5000, 5000);
            const b = ship(2, 5000, 5400, 0);
            // b starts 90° off a's nose... put it ahead instead, then step it aside when the missile is out.
            b.ship.x = 5500;
            b.ship.y = 5000;
            const w = world([a, b]);
            w.run(LOCK_TICKS + 10, () => w.missiles.count > 0);
            if (how === 'dies') {
                b.ship.alive = false;
                b.ship.respawnTick = w.t + 1000;
            } else w.leave(b);
            w.step();
            const m = w.missiles.all()[0];
            expect(m.target, how).toBe(0);
            const angle = m.angle;
            w.run(30);
            expect(w.missiles.all()[0].angle).toBe(angle);
        }
    });

    it('ends at the walls', () => {
        const a = shooter(9800, 5000);
        const b = ship(2, 10000, 5000);
        const w = world([a, b]);
        // b leaves as soon as it is fired at: the missile flies straight on into the wall.
        w.run(LOCK_TICKS + 10, () => w.missiles.count > 0);
        w.leave(b);
        w.run(40);
        const gone = w.gone();
        expect(gone).toHaveLength(1);
        expect(gone[0].why).toBe(MissileEnd.Wall);
        expect(gone[0].x).toBeGreaterThan(10000);
    });

    it('never hits its shooter, but hits any other ship in the way', () => {
        // c sits between a and b: the missile takes c.
        const a = shooter(5000, 5000);
        const b = ship(2, 5500, 5000);
        const c = ship(3, 5250, 5000);
        const w = world([a, b, c]);
        // c joins once the lock is on b (ships nearer the nose are preferred, so add it after).
        w.all.delete(c);
        w.run(LOCK_TICKS + 4, () => w.missiles.count > 0);
        w.all.add(c);
        w.run(100, () => w.events.length > 0);
        expect(w.gone()[0]).toMatchObject({ why: MissileEnd.Ship, struck: 3 });
        expect(w.events[0].p).toBe(c);
        expect(a.ship.alive).toBe(true);
        // c never had the missile in a snapshot (this world sends none), and isn't its target: told all
        // the same, as the ship it struck, so its client hears of the Pierce before the snapshot (#90's attack).
        expect(w.sent.some((s) => s.to === c && s.type === MsgType.MissileGone)).toBe(true);
    });
});

describe('Missiles: rocks', () => {
    it('stops at a rock it is led into, which breaks TELEGRAPH_TICKS later, announced at once; a special one leaves a drop', () => {
        // Find a rock, park the target just behind it from the shooter's side, and let the missile come.
        const a = shooter(0, 0);
        const b = ship(2, 0, 0);
        const w = world([a, b], 500);
        const { field } = w;
        const p: Point = { x: 0, y: 0 };
        let rock = -1;
        for (let i = 0; i < field.count; i++) {
            asteroidAt(field, i, 100, p);
            if (isSpecial(i) && p.x > 1500 && p.x < 8500 && p.y > 1500 && p.y < 8500) {
                rock = i;
                break;
            }
        }
        expect(rock).toBeGreaterThanOrEqual(0);
        // The rock moves; the shooter and target are placed (and kept) on its line at the firing tick.
        const fireAt = LOCK_TICKS + 4;
        const keep = (t: number) => {
            const at: Point = { x: 0, y: 0 };
            // Aim along +x through where the rock will be ~20 ticks after firing.
            asteroidAt(field, rock, fireAt + 20, at);
            a.ship.x = Math.fround(at.x - 260); a.ship.y = Math.fround(at.y); a.ship.vx = 0; a.ship.vy = 0;
            b.ship.x = Math.fround(at.x + 200); b.ship.y = Math.fround(at.y); b.ship.vx = 0; b.ship.vy = 0;
            a.ship.alive = b.ship.alive = true;
            return t;
        };
        // Hold both in place (rocks may drift near; they're kept alive by the reset) until it is fired.
        a.ship.grace = b.ship.grace = true;
        for (let t = 0; t < fireAt + 10 && w.missiles.stats.fired === 0; t++) {
            keep(t);
            a.ship.grace = b.ship.grace = true;
            w.step();
        }
        expect(w.missiles.stats.fired).toBe(1);
        w.run(60, () => w.gone().length > 0);
        const gone = w.gone();
        expect(gone[0].why).toBe(MissileEnd.Rock);
        const broke = w.sent.filter((s) => s.type === MsgType.RockBroken).map((s) => decodeRockBroken(s.msg)!);
        expect(broke).toHaveLength(2); // to each player
        const { index, tick } = broke[0][0];
        expect(index).toBe(gone[0].struck);
        expect(tick).toBe(gone[0].tick + TELEGRAPH_TICKS);
        expect(rockGone(field, index, tick - 1)).toBe(false);
        expect(rockGone(field, index, tick)).toBe(true);
        expect(b.ship.alive).toBe(true);
        // A glowing rock (#77): it leaves a drop where it breaks, as a bolt's would.
        expect(w.drops.list).toHaveLength(1);
        expect(w.drops.list[0].openTick).toBe(tick);
    });
});
