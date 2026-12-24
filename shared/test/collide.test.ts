import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LifeEvent, RESPAWN_TICKS, SHIP_RADIUS, SHIELD_LINGER_TICKS, SPAWN_CLEAR, TICK_RATE, TORUS_SIZE,
    asteroidAt, copyShip, createShip, killShip, makeField, makeNearIndex, mulberry32, shipHitsAsteroid,
    spawnShip, stepPlayer, type Point,
} from '../src';
import { GOLDEN_LIFE_10K, lifeReplay } from './scriptedReplay';

const field = makeField(ASTEROID_SEED);

/** Every asteroid, the slow way: the nearest copy on the torus, circle against circle. */
function bruteHits(x: number, y: number, tick: number): boolean {
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < field.count; i++) {
        asteroidAt(field, i, tick, p);
        let dx = p.x - x;
        let dy = p.y - y;
        dx -= Math.round(dx / TORUS_SIZE) * TORUS_SIZE;
        dy -= Math.round(dy / TORUS_SIZE) * TORUS_SIZE;
        const reach = SHIP_RADIUS + field.radius[i];
        if (dx * dx + dy * dy <= reach * reach) return true;
    }
    return false;
}

describe('shipHitsAsteroid', () => {
    it('agrees with a brute-force check over many ticks, near and far from rocks', () => {
        const index = makeNearIndex(field);
        const rand = mulberry32(99);
        const ship = createShip(0, 0);
        const p: Point = { x: 0, y: 0 };
        let hits = 0;
        let checks = 0;
        // Ticks walk forward like a server's (with jumps), so the index is reused and rebuilt.
        for (let tick = 0; tick < 20_000; tick += 1 + Math.floor(rand() * 40)) {
            for (let k = 0; k < 10; k++) {
                if (k < 6) {
                    // Near a rock: within reach of the edge, so many touch and many just miss.
                    asteroidAt(field, Math.floor(rand() * field.count), tick, p);
                    const a = rand() * 2 * Math.PI;
                    const d = rand() * (SHIP_RADIUS + 30);
                    ship.x = Math.fround(Math.min(GAME_SIZE, Math.max(0, p.x + d * Math.cos(a))));
                    ship.y = Math.fround(Math.min(GAME_SIZE, Math.max(0, p.y + d * Math.sin(a))));
                } else {
                    ship.x = Math.fround(rand() * GAME_SIZE);
                    ship.y = Math.fround(rand() * GAME_SIZE);
                }
                const got = shipHitsAsteroid(ship, index, tick);
                expect(got, `ship (${ship.x}, ${ship.y}) at tick ${tick}`).toBe(bruteHits(ship.x, ship.y, tick));
                if (got) hits++;
                checks++;
            }
        }
        expect(checks).toBeGreaterThan(4000);
        expect(hits).toBeGreaterThan(checks / 5);
        expect(hits).toBeLessThan(checks * 0.8);
    });

    it('counts touching as a hit, and a hair further as a miss', () => {
        const index = makeNearIndex(field);
        const p: Point = { x: 0, y: 0 };
        // A rock well inside the walls at tick 100.
        let i = 0;
        for (; i < field.count; i++) {
            asteroidAt(field, i, 100, p);
            if (p.x > 1000 && p.x < 9000 && p.y > 1000 && p.y < 9000 && !bruteHits(p.x + 200, p.y, 100)) break;
        }
        const reach = SHIP_RADIUS + field.radius[i];
        const ship = createShip(0, 0);
        ship.x = p.x + reach - 0.01;
        ship.y = p.y;
        expect(shipHitsAsteroid(ship, index, 100)).toBe(true);
        ship.x = p.x + reach + 0.01;
        expect(shipHitsAsteroid(ship, index, 100)).toBe(bruteHits(ship.x, ship.y, 100));
    });

    it('throws a RangeError for a non-finite ship rather than flying through', () => {
        const ship = createShip(0, 0);
        ship.x = NaN;
        expect(() => shipHitsAsteroid(ship, makeNearIndex(field), 1)).toThrow(RangeError);
    });
});

describe('spawnShip', () => {
    it('puts the ship clear of rocks, inside the walls, the same way every time', () => {
        const index = makeNearIndex(field);
        const a = createShip(0, 0);
        const b = createShip(0, 0);
        for (let t = 0; t < 3000; t += 37) {
            for (const id of [1, 2, 65535]) {
                spawnShip(a, index, id, t);
                spawnShip(b, makeNearIndex(field), id, t);
                expect(b).toEqual(a);
                expect(a.alive && a.shielded && !a.grace && a.score === 0 && a.respawnTick === t && a.vx === 0 && a.vy === 0).toBe(true);
                expect(Math.min(a.x, a.y)).toBeGreaterThanOrEqual(500);
                expect(Math.max(a.x, a.y)).toBeLessThanOrEqual(GAME_SIZE - 500);
                // Clear by SPAWN_CLEAR: no rock's circle within that of the centre.
                const p: Point = { x: 0, y: 0 };
                for (let i = 0; i < field.count; i++) {
                    asteroidAt(field, i, t, p);
                    expect(Math.hypot(p.x - a.x, p.y - a.y)).toBeGreaterThan(SPAWN_CLEAR);
                }
            }
        }
        // Different ids and ticks give different points.
        spawnShip(a, index, 1, 10);
        spawnShip(b, index, 2, 10);
        expect(a.x).not.toBe(b.x);
    });
});

describe('stepPlayer', () => {
    /** A ship parked in a rock's path, `lead` ticks before it arrives. */
    function inPath(lead: number) {
        const index = makeNearIndex(field);
        const p: Point = { x: 0, y: 0 };
        for (let i = 0; i < field.count; i++) {
            asteroidAt(field, i, 200 + lead, p);
            if (p.x < 1000 || p.x > 9000 || p.y < 1000 || p.y > 9000) continue;
            const s = createShip(p.x, p.y);
            s.respawnTick = 0;
            // Nothing touches the spot before the rock does.
            let clear = true;
            for (let t = 200; t < 200 + lead - 15 && clear; t++) clear = !shipHitsAsteroid(s, index, t);
            if (clear) return { index, s, hitBy: 200 + lead };
        }
        throw new Error('no rock found');
    }

    it('dies on contact, stays dead 3 s ignoring input, then respawns clear with score 0', () => {
        const { index, s } = inPath(60);
        let died = -1;
        for (let t = 200; t < 300 && died < 0; t++) if (stepPlayer(s, 0, t, index, 7) === LifeEvent.Died) died = t;
        expect(died).toBeGreaterThan(200);
        expect(shipHitsAsteroid(s, index, died)).toBe(true);
        expect(s).toMatchObject({ alive: false, respawnTick: died + RESPAWN_TICKS, score: 0, vx: 0, vy: 0 });
        const where = { x: s.x, y: s.y };
        for (let t = died + 1; t < died + RESPAWN_TICKS; t++) {
            expect(stepPlayer(s, INPUT_THRUST, t, index, 7)).toBe(LifeEvent.None);
            expect(s).toMatchObject({ alive: false, ...where });
        }
        expect(stepPlayer(s, INPUT_THRUST, died + RESPAWN_TICKS, index, 7)).toBe(LifeEvent.Respawned);
        expect(s).toMatchObject({ alive: true, respawnTick: died + RESPAWN_TICKS, score: 0 });
        expect(shipHitsAsteroid(s, index, died + RESPAWN_TICKS)).toBe(false);
        const there = copyShip(s, createShip(0, 0));
        spawnShip(there, index, 7, died + RESPAWN_TICKS);
        expect(s).toEqual(there);
    });

    it('scores 10 a second while alive', () => {
        const index = makeNearIndex(field);
        const s = createShip(0, 0);
        spawnShip(s, index, 3, 1000);
        s.shielded = false; // (a shielded ship scores nothing, below)
        for (let t = 1001; t <= 1000 + 2 * TICK_RATE; t++) stepPlayer(s, 0, t, index, 3);
        expect(s.alive).toBe(true);
        expect(s.score).toBe(20);
    });

    it('with grace, survives the rock it is in and loses grace once clear', () => {
        const { index, s } = inPath(60);
        // As after a stall: the rock is already on the ship when the loop resumes.
        let first = 200;
        while (!shipHitsAsteroid(s, index, first)) first++;
        s.grace = true;
        let inRock = 0;
        for (let t = first; t < first + 200; t++) {
            expect(stepPlayer(s, 0, t, index, 7)).toBe(LifeEvent.None);
            if (shipHitsAsteroid(s, index, t)) inRock++;
            else if (inRock) break;
        }
        expect(inRock).toBeGreaterThan(1);
        expect(s.alive).toBe(true);
        expect(s.grace).toBe(false);
        // Without grace the same rock kills.
        const { index: i2, s: s2 } = inPath(60);
        let died = false;
        for (let t = 200; t < first + 200 && !died; t++) died = stepPlayer(s2, 0, t, i2, 7) === LifeEvent.Died;
        expect(died).toBe(true);
    });

    it('spawn protection: a fresh ship that sits still survives any rock, however long it waits', () => {
        const { index, s } = inPath(60); // a rock arrives ~60 ticks after tick 200
        Object.assign(s, { shielded: true, shieldLinger: 0, respawnTick: 190 });
        let died = false;
        // Far past the old 3 s cap, with rocks passing through the ship the whole way.
        for (let t = 200; t < 200 + 60 * TICK_RATE; t++) died ||= stepPlayer(s, 0, t, index, 7) === LifeEvent.Died;
        expect(died).toBe(false);
        expect(s).toMatchObject({ shielded: true, shieldLinger: 0, grace: false });
    });

    it('turning alone changes nothing: the shield waits for the first thrust (the how-to-play card does too)', () => {
        const { index, s } = inPath(60);
        Object.assign(s, { shielded: true, shieldLinger: 0, respawnTick: 190 });
        for (let t = 200; t < 200 + 10 * TICK_RATE; t++) {
            expect(stepPlayer(s, t % 2 ? INPUT_LEFT : INPUT_RIGHT, t, index, 7)).toBe(LifeEvent.None);
        }
        expect(s).toMatchObject({ alive: true, shielded: true, shieldLinger: 0, score: 0 });
        stepPlayer(s, INPUT_THRUST | INPUT_LEFT, 200 + 10 * TICK_RATE, index, 7);
        expect(s).toMatchObject({ shielded: true, shieldLinger: SHIELD_LINGER_TICKS });
    });

    it('the first thrust starts a 1 s linger: shielded on the thrust tick and the 29 after, gone on the 30th', () => {
        const { index, s } = inPath(60);
        Object.assign(s, { shielded: true, shieldLinger: 0, respawnTick: 190 });
        for (let t = 200; t < 210; t++) stepPlayer(s, t % 2 ? INPUT_LEFT : 0, t, index, 7);
        expect(s.shielded).toBe(true);
        stepPlayer(s, INPUT_THRUST | INPUT_RIGHT, 210, index, 7);
        expect(s).toMatchObject({ shielded: true, shieldLinger: SHIELD_LINGER_TICKS });
        // More input doesn't extend it; idle doesn't shorten it.
        for (let t = 211; t < 210 + SHIELD_LINGER_TICKS; t++) {
            stepPlayer(s, t % 2 ? INPUT_THRUST : 0, t, index, 7);
            expect(s.shielded).toBe(true);
        }
        stepPlayer(s, INPUT_THRUST, 210 + SHIELD_LINGER_TICKS, index, 7);
        expect(s).toMatchObject({ shielded: false, shieldLinger: 0 });
    });

    it('a rock on the ship during the linger kills nobody, and the hand-over to grace saves it after', () => {
        const { index, s } = inPath(60);
        let h = 200;
        while (!shipHitsAsteroid(s, index, h)) h++;
        // The first thrust comes so that the shield drops one tick into the rock.
        const first = h + 1 - SHIELD_LINGER_TICKS;
        Object.assign(s, { shielded: true, shieldLinger: 0, respawnTick: 190 });
        let died = false;
        for (let t = 200; t <= h + 1; t++) died ||= stepPlayer(s, t === first ? INPUT_THRUST : 0, t, index, 7) === LifeEvent.Died;
        expect(died).toBe(false);
        expect(s).toMatchObject({ shielded: false, grace: true, alive: true });
        for (let t = h + 2; shipHitsAsteroid(s, index, t - 1); t++) died ||= stepPlayer(s, 0, t, index, 7) === LifeEvent.Died;
        expect(died).toBe(false);
        expect(s.grace).toBe(false);
    });

    it('a shielded ship scores nothing, however long it sits; the score starts when the shield ends', () => {
        const index = makeNearIndex(field);
        const s = createShip(0, 0);
        spawnShip(s, index, 3, 1000);
        for (let t = 1001; t <= 1000 + 20 * TICK_RATE; t++) stepPlayer(s, 0, t, index, 3);
        expect(s).toMatchObject({ alive: true, shielded: true, score: 0 });
        const first = 1000 + 20 * TICK_RATE + 1;
        for (let t = first; t < first + SHIELD_LINGER_TICKS; t++) stepPlayer(s, t === first ? INPUT_THRUST : 0, t, index, 3);
        expect(s.score).toBe(0); // the linger is shielded too
        for (let t = first + SHIELD_LINGER_TICKS; t < first + SHIELD_LINGER_TICKS + 30; t++) stepPlayer(s, 0, t, index, 3);
        expect(s.score).toBe(10); // +1 every 3 ticks, paced by respawnTick
    });

    it('every spawn and respawn starts shielded; death clears it', () => {
        const index = makeNearIndex(field);
        const s = createShip(0, 0);
        spawnShip(s, index, 1, 0);
        expect(s.shielded).toBe(true);
        killShip(s, 10);
        expect(s.shielded).toBe(false);
        expect(stepPlayer(s, 0, 10 + RESPAWN_TICKS, index, 1)).toBe(LifeEvent.Respawned);
        expect(s.shielded).toBe(true);
    });

    it('killShip leaves the ship where it is', () => {
        const s = createShip(123, 456);
        s.score = 50;
        killShip(s, 10);
        expect(s).toMatchObject({ x: 123, y: 456, alive: false, respawnTick: 10 + RESPAWN_TICKS, score: 0 });
    });
});

describe('determinism', () => {
    it('10,000 ticks of scripted flight through the field hash to the golden value', () => {
        const out = { deaths: 0, respawns: 0 };
        expect(lifeReplay(10_000, out).toString(16)).toBe(GOLDEN_LIFE_10K.toString(16));
        expect(out.deaths).toBeGreaterThan(5); // the script really dies, and comes back
        expect(out.respawns).toBe(out.deaths);
    });
});

