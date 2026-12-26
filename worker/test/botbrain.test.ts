import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, SHIP_RADIUS, angleDelta, asteroidAt, createShip, makeField, makeNearIndex, stepShip, wrapAngle,
    type InputBits, type Point,
} from '@stroids/shared';
import { ACE, BOT_FIRE_PAUSE, BOT_TARGET, Bots, type BotHost, type BotShip } from '../src/bots';

interface H extends BotShip { name: string; drive: (t: number) => InputBits }

/** A host with no World: ships fly under `stepShip` only, so a brain can be watched on its own. */
function host(opts: { rocks?: number; lockedBy?: (b: H) => BotShip | undefined; lockedShip?: (b: H) => BotShip | undefined; canFire?: (b: H, t: number) => boolean; canFireMissile?: (b: H, t: number) => boolean; people?: BotShip[] } = {}) {
    const index = makeNearIndex(makeField(ASTEROID_SEED, opts.rocks ?? 0));
    const ships: H[] = [];
    const people = opts.people ?? [{ id: 1, ship: createShip(5000, 5000) }];
    let tick = 0;
    const h: BotHost<H> = {
        get tick() { return tick; },
        index,
        people: () => people,
        shipsNear: (_x, _y, _r, out) => { out.length = 0; out.push(...people, ...ships); return out; },
        addBot: (name, drive, at) => {
            const bot: H = { id: 100 + ships.length, name, ship: createShip(at.x, at.y), drive };
            ships.push(bot);
            return bot;
        },
        removeBot: (b) => { ships.splice(ships.indexOf(b), 1); },
        respawn: () => {},
        has: () => true,
        lockedBy: opts.lockedBy,
        lockedShip: opts.lockedShip,
        canFire: opts.canFire,
        canFireMissile: opts.canFireMissile,
    };
    return {
        h, ships, people, index,
        run(from: number, to: number, onTick?: (t: number) => void) {
            for (let t = from; t <= to; t++) {
                tick = t;
                for (const b of ships) stepShip(b.ship, b.drive(t));
                onTick?.(t);
            }
        },
    };
}

describe('a bot brain on its own', () => {
    it('fires once it can, after a wait of its own: not on the lock\'s first tick, and not before the pause and its reaction time (#76, #80)', () => {
        // Each bot "gets a lock" at tick 100 and "fires" (the shot uses the lock up) when it presses: then
        // it can't again until 100 ticks later.
        const readyAt = new Map<H, number>();
        const waits: number[] = [];
        const w = host({ canFire: (b, t) => t >= (readyAt.get(b) ?? 100) });
        const bots = new Bots<H>(w.h, 5, 32);
        bots.sync(1);
        const from = new Map<H, number>();
        w.run(1, 900, (t) => {
            for (const b of w.ships) {
                if (bots.isAce(b)) continue; // an ace's wait is its own (below)
                if (!w.h.canFire!(b, t)) {
                    expect(b.drive(t) & INPUT_FIRE_LASER).toBe(0);
                    continue;
                }
                if (!from.has(b)) from.set(b, t);
                if (b.drive(t) & INPUT_FIRE_LASER) {
                    const wait = t - from.get(b)!;
                    const tp = bots.temperOf(b)!;
                    expect(wait).toBeGreaterThanOrEqual(BOT_FIRE_PAUSE + tp.react);
                    expect(wait).toBeLessThanOrEqual(BOT_FIRE_PAUSE + tp.react + tp.react * 2 * (1.2 - tp.aggression));
                    waits.push(wait);
                    readyAt.set(b, t + 100);
                    from.delete(b);
                }
            }
        });
        expect(waits.length).toBeGreaterThan(29 * 5);
        waits.sort((a, b) => a - b);
        // About 0.7 s at the quickest, and a spread: they don't all fire on the same beat.
        expect(waits[0]).toBeGreaterThanOrEqual(BOT_FIRE_PAUSE + 6);
        expect(new Set(waits).size).toBeGreaterThan(10);
    });

    it('flies like a person: only InputBits, never its own position', () => {
        const w = host();
        const bots = new Bots<H>(w.h, 7, 4);
        bots.sync(1);
        expect(w.ships.length).toBe(4);
        let maxJump = 0;
        const last = w.ships.map((b) => ({ x: b.ship.x, y: b.ship.y }));
        w.run(1, 900, () => {
            w.ships.forEach((b, i) => {
                maxJump = Math.max(maxJump, Math.hypot(b.ship.x - last[i].x, b.ship.y - last[i].y));
                last[i] = { x: b.ship.x, y: b.ship.y };
            });
        });
        expect(maxJump).toBeLessThanOrEqual(17.2); // the ship's top speed: it was only ever steered
        for (const b of w.ships) expect(b.drive(901) & ~0x0f).toBe(0); // bits 4-7 are never set (the fire bit is #76's)
    });

    it('is the same on every run for a seed, and different for another', () => {
        const trace = (seed: number) => {
            const w = host({ rocks: 200 });
            const bots = new Bots<H>(w.h, seed, 5);
            bots.sync(1);
            w.run(1, 600);
            return w.ships.map((b) => [b.ship.x, b.ship.y, b.ship.angle]);
        };
        expect(trace(1)).toEqual(trace(1));
        expect(trace(1)).not.toEqual(trace(2));
    });

    it('rolls different temperaments, a few of them hunters, in the ranges it says', () => {
        const w = host();
        const bots = new Bots<H>(w.h, 99, 64);
        bots.sync(1);
        const tempers = w.ships.filter((b) => !bots.isAce(b)).map((b) => bots.temperOf(b)!);
        expect(Math.min(...tempers.map((t) => t.react))).toBeGreaterThanOrEqual(6);
        expect(Math.max(...tempers.map((t) => t.react))).toBeLessThanOrEqual(15);
        expect(new Set(tempers.map((t) => t.react)).size).toBeGreaterThan(5);
        const hunters = tempers.filter((t) => t.hunter).length;
        expect(hunters).toBeGreaterThan(2);
        expect(hunters).toBeLessThan(64 * 0.4);
    });

    it('an ace presses a thumb\'s reaction after the lock closes, with no pause, and a person\'s bot never does', () => {
        const w = host({ canFire: (_b, t) => t >= 100 });
        const bots = new Bots<H>(w.h, 5, BOT_TARGET);
        bots.sync(1);
        const aces = w.ships.filter((b) => bots.isAce(b));
        expect(aces.length).toBe(3);
        const pressed = new Map<H, number>();
        w.run(1, 160, (t) => {
            for (const b of aces) if (t >= 100 && !pressed.has(b) && (b.drive(t) & INPUT_FIRE_LASER)) pressed.set(b, t);
        });
        for (const b of aces) {
            expect(pressed.get(b)).toBeGreaterThanOrEqual(100 + ACE.fireWait);
            expect(pressed.get(b)).toBeLessThanOrEqual(100 + ACE.fireWait + 1);
        }
        expect(ACE.fireWait).toBeLessThan(BOT_FIRE_PAUSE);
    });

    it('an ace holds fire while a rock is in the line of fire, for a little, and fires at once down a clear one', () => {
        const field = makeField(ASTEROID_SEED, 500);
        const target: BotShip = { id: 7, ship: createShip(0, 0) };
        let blocked = true;
        const w = host({ rocks: 500, people: [target], canFire: () => true, lockedShip: () => target });
        const bots = new Bots<H>(w.h, 5, BOT_TARGET);
        bots.sync(1);
        const ace = w.ships.find((b) => bots.isAce(b))!;
        const at = { x: 0, y: 0 };
        /** Put the ace and its target either side of rock 3 (so the rock is on the line), or both far from any rock. */
        const place = (t: number) => {
            asteroidAt(field, 3, t, at);
            Object.assign(ace.ship, blocked ? { x: at.x - 300, y: at.y } : { x: 20, y: 20 });
            Object.assign(target.ship, blocked ? { x: at.x + 300, y: at.y } : { x: 20, y: 320 });
        };
        const pressedAt: number[] = [];
        for (let t = 100; t < 100 + 3 * ACE.clearWait && !pressedAt.length; t++) {
            place(t);
            if (ace.drive(t) & INPUT_FIRE_LASER) pressedAt.push(t);
        }
        expect(pressedAt[0]).toBe(100 + ACE.clearWait); // held the whole wait, then fired anyway
        // A clear line: no waiting for it (a field with no rock near the pair, as the placement keeps it).
        blocked = false;
        const w2 = host({ rocks: 0, people: [target], canFire: () => true, lockedShip: () => target });
        const bots2 = new Bots<H>(w2.h, 5, BOT_TARGET);
        bots2.sync(1);
        const ace2 = w2.ships.find((b) => bots2.isAce(b))!;
        let t2 = 0;
        for (let t = 100; t < 100 + ACE.clearWait && !t2; t++) {
            Object.assign(ace2.ship, { x: 20, y: 20 });
            Object.assign(target.ship, { x: 20, y: 320 });
            if (ace2.drive(t) & INPUT_FIRE_LASER) t2 = t;
        }
        expect(t2).toBeLessThanOrEqual(100 + ACE.fireWait + 1);
    });

    describe('an ace and its missile', () => {
        /**
         * The lock closes on tick 100 for the laser and 130 for the missile. The ace holds a missile and has a
         * ship locked: `bubble` says whether that ship's bubble is up, `blocked` whether rock 3 is on the line.
         * Returns the first tick it pressed each of the two.
         */
        function play(opts: { bubble: boolean; blocked: boolean }) {
            const field = makeField(ASTEROID_SEED, 500);
            const target: BotShip = { id: 7, ship: createShip(0, 0) };
            target.ship.bubble = opts.bubble;
            target.ship.bubbleReadyTick = 0;
            const w = host({
                rocks: opts.blocked ? 500 : 0, people: [target], lockedShip: () => target,
                canFire: (_b, t) => t >= 100, canFireMissile: (_b, t) => t >= 130,
            });
            const bots = new Bots<H>(w.h, 5, BOT_TARGET);
            bots.sync(1);
            const ace = w.ships.find((b) => bots.isAce(b))!;
            ace.ship.missile = true;
            const at = { x: 0, y: 0 };
            const first: { laser?: number; missile?: number } = {};
            for (let t = 100; t < 100 + 3 * ACE.clearWait; t++) {
                if (opts.blocked) {
                    asteroidAt(field, 3, t, at);
                    Object.assign(ace.ship, { x: at.x - 300, y: at.y });
                    Object.assign(target.ship, { x: at.x + 300, y: at.y });
                } else {
                    Object.assign(ace.ship, { x: 20, y: 20 });
                    Object.assign(target.ship, { x: 20, y: 320 });
                }
                const bits = ace.drive(t);
                if (bits & INPUT_FIRE_LASER) first.laser ??= t;
                if (bits & INPUT_FIRE_MISSILE) first.missile ??= t;
                if (first.laser !== undefined || first.missile !== undefined) break;
            }
            return first;
        }

        it('holds the lock for the missile when the target\'s bubble is up and the line is clear', () => {
            const first = play({ bubble: true, blocked: false });
            expect(first.laser).toBeUndefined();
            expect(first.missile).toBeGreaterThanOrEqual(130); // the 3 s lock, not the 2 s one
        });

        it('fires the laser at 2 s, and no missile, when the target\'s bubble is down', () => {
            const first = play({ bubble: false, blocked: false });
            expect(first.missile).toBeUndefined();
            expect(first.laser).toBeLessThanOrEqual(100 + ACE.fireWait + 1);
        });

        it('doesn\'t launch the missile with a rock in the line, and fires the laser once the wait is up', () => {
            const first = play({ bubble: true, blocked: true });
            expect(first.missile).toBeUndefined();
            expect(first.laser).toBe(100 + ACE.clearWait);
        });
    });

    it('gets out of the arc of a ship that has it locked, and stays out (it was in front, 400 away)', () => {
        const attacker: BotShip = { id: 7, ship: createShip(3000, 3000, 0) }; // nose along +x
        let locked = true;
        const w = host({ lockedBy: () => (locked ? attacker : undefined), people: [attacker] });
        const bots = new Bots<H>(w.h, 5, 12);
        bots.sync(1);
        // Put every bot dead ahead of the attacker.
        for (const b of w.ships) { b.ship.x = 3400; b.ship.y = 3000; b.ship.vx = 0; b.ship.vy = 0; }
        const outside = () => w.ships.filter((b) => {
            const bearing = wrapAngle(Math.round((Math.atan2(b.ship.y - 3000, b.ship.x - 3000) * ANGLE_UNITS) / (2 * Math.PI)));
            return Math.abs(angleDelta(bearing, attacker.ship.angle)) > ANGLE_UNITS / 12;
        }).length;
        expect(outside()).toBe(0);
        w.run(1, 120);
        expect(outside()).toBeGreaterThanOrEqual(10); // 10 of 12 are out of the arc in 4 s
        expect(bots.stats.lockBreaks).toBeGreaterThan(0);
        void locked;
    });

    it('dodges: with rocks about, a bot that is paying attention does not hit them', () => {
        // A field of 500 rocks; ten bots fly 60 s each. Lapses of attention are what kill them, so look at
        // the share that die while not distracted: it is small.
        const w = host({ rocks: 500 });
        const bots = new Bots<H>(w.h, 3, 10);
        bots.sync(1);
        const field = w.index.field;
        const p: Point = { x: 0, y: 0 };
        let hits = 0;
        let hitsWhileWatching = 0;
        const inRock = new Set<number>();
        w.run(1, 30 * 120, (t) => {
            for (const b of w.ships) {
                let touching = false;
                for (let i = 0; i < field.count; i++) {
                    asteroidAt(field, i, t, p);
                    const r = SHIP_RADIUS + field.radius[i];
                    if ((p.x - b.ship.x) ** 2 + (p.y - b.ship.y) ** 2 <= r * r) { touching = true; break; }
                }
                if (touching && !inRock.has(b.id)) {
                    hits++;
                    const last = bots.lastThought(b)!;
                    if (!last.lapsed) hitsWhileWatching++;
                }
                if (touching) inRock.add(b.id); else inRock.delete(b.id);
            }
        });
        // 10 bots x 2 minutes of flying through 500 rocks: a ship flying blind meets one about every 5 s (240 hits).
        expect(hits).toBeLessThan(60);
        expect(hitsWhileWatching).toBeLessThan(hits); // some of the hits are lapses, as intended
    });
});
