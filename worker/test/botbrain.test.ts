import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, ASTEROID_SEED, INPUT_FIRE_LASER, SHIP_RADIUS, angleDelta, asteroidAt, createShip, makeField, makeNearIndex, stepShip, wrapAngle,
    type InputBits, type Point,
} from '@stroids/shared';
import { BOT_FIRE_PAUSE, Bots, type BotHost, type BotShip } from '../src/bots';

interface H extends BotShip { name: string; drive: (t: number) => InputBits }

/** A host with no World: ships fly under `stepShip` only, so a brain can be watched on its own. */
function host(opts: { rocks?: number; lockedBy?: (b: H) => BotShip | undefined; canFire?: (b: H, t: number) => boolean; people?: BotShip[] } = {}) {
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
        canFire: opts.canFire,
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
        // Each bot "gets a lock" at tick 100 and "fires" (the laser goes to cooldown) when it presses: then
        // it can't again until 100 ticks later.
        const readyAt = new Map<H, number>();
        const waits: number[] = [];
        const w = host({ canFire: (b, t) => t >= (readyAt.get(b) ?? 100) });
        const bots = new Bots<H>(w.h, 5, 32);
        bots.sync(1);
        const from = new Map<H, number>();
        w.run(1, 900, (t) => {
            for (const b of w.ships) {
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
        expect(waits.length).toBeGreaterThan(32 * 5);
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
        const tempers = w.ships.map((b) => bots.temperOf(b)!);
        expect(Math.min(...tempers.map((t) => t.react))).toBeGreaterThanOrEqual(6);
        expect(Math.max(...tempers.map((t) => t.react))).toBeLessThanOrEqual(15);
        expect(new Set(tempers.map((t) => t.react)).size).toBeGreaterThan(5);
        const hunters = tempers.filter((t) => t.hunter).length;
        expect(hunters).toBeGreaterThan(2);
        expect(hunters).toBeLessThan(64 * 0.4);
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
