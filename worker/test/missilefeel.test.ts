/**
 * How a missile feels, in numbers (#79): its hit rate against ships that hold course, turn, and
 * flee, over random worlds of 500 rocks. Each run launches one missile from 300 to 600 away (the
 * lock's range) at a ship cruising at 40 to 80% of top speed, and flies both until it ends.
 */
import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LifeEvent, MISSILE_LIFE_TICKS, MissileEnd, createShip, makeField,
    makeNearIndex, mulberry32, shipHitsAsteroid, stepPlayer, type MissileState, type ShipState,
} from '@stroids/shared';
import { Combat } from '../src/Combat';
import { Missiles } from '../src/Missiles';

interface P { id: number; ship: ShipState; visible: Set<P>; lastBits: number }
type Brain = (t: number, s: ShipState, m: MissileState | undefined) => number;

const UNITS = ANGLE_UNITS / (2 * Math.PI);
const toward = (s: ShipState, a: number) => {
    const d = ((Math.round(a * UNITS) - s.angle) % ANGLE_UNITS + ANGLE_UNITS * 1.5) % ANGLE_UNITS - ANGLE_UNITS / 2;
    return d > 40 ? INPUT_RIGHT : d < -40 ? INPUT_LEFT : 0;
};
const brains: Record<string, () => Brain> = {
    /** Straight on, thrusting a third of the time: about 40% of top speed, as cruising. */
    'holds course': () => (t) => (t % 3 === 0 ? INPUT_THRUST : 0),
    /** A steady turn one way, thrusting half the time. */
    turns: () => (t) => INPUT_RIGHT | (t % 2 === 0 ? INPUT_THRUST : 0),
    /** Jinks: hard one way then the other every 2/3 s, thrusting half the time. */
    jinks: () => (t) => (Math.floor(t / 20) % 2 ? INPUT_RIGHT : INPUT_LEFT) | (t % 2 === 0 ? INPUT_THRUST : 0),
    /** Once it sees the missile (after a 0.3 s reaction), straight away from it, flat out. */
    flees: () => (t, s, m) => (m && t > m.born + 9 ? INPUT_THRUST | toward(s, Math.atan2(s.y - m.y, s.x - m.x)) : t % 3 === 0 ? INPUT_THRUST : 0),
};

function trial(seed: number, brain: Brain) {
    const rand = mulberry32(seed);
    const field = makeField(seed, 500);
    const index = makeNearIndex(field);
    const combat = new Combat<P>(index);
    const missiles = new Missiles<P>(index, combat);
    // A target somewhere clear, cruising at 40 to 80% of top speed on a random heading.
    let target!: P;
    for (let i = 0; i < 100; i++) {
        const s = createShip(2000 + rand() * 6000, 2000 + rand() * 6000, Math.floor(rand() * ANGLE_UNITS));
        const v = (0.4 + 0.4 * rand()) * 17.14;
        s.vx = Math.fround(v * Math.cos(s.angle / UNITS));
        s.vy = Math.fround(v * Math.sin(s.angle / UNITS));
        target = { id: 2, ship: s, visible: new Set(), lastBits: 0 };
        if (!shipHitsAsteroid(s, index, 0)) break;
    }
    const d = 300 + rand() * 300;
    const a = rand() * 2 * Math.PI;
    const shooter: P = { id: 1, ship: createShip(target.ship.x + d * Math.cos(a), target.ship.y + d * Math.sin(a)), visible: new Set(), lastBits: 0 };
    shooter.ship.angle = (Math.round(Math.atan2(target.ship.y - shooter.ship.y, target.ship.x - shooter.ship.x) * UNITS) + ANGLE_UNITS) % ANGLE_UNITS;
    const all = new Set([target]);
    const m = missiles.launch(shooter, target, 0);
    let end: MissileEnd | 'rock-death' | undefined;
    const gone: number[] = [];
    for (let t = 1; t <= MISSILE_LIFE_TICKS + 2 && end === undefined; t++) {
        combat.land(t);
        target.lastBits = brain(t, target.ship, missiles.count ? m : undefined);
        const e = stepPlayer(target.ship, target.lastBits, t, index, 2, combat.effectsOf(target));
        if (e === LifeEvent.Died) end = 'rock-death';
        if (e === LifeEvent.Killed) end = MissileEnd.Ship;
        missiles.step(all, t, (_p, msg) => gone.push(new Uint8Array(msg)[0]));
        if (!missiles.count && end === undefined) {
            const s = missiles.stats;
            end = s.rocks ? MissileEnd.Rock : s.walls ? MissileEnd.Wall : s.expired ? MissileEnd.Expired : undefined;
        }
    }
    return end;
}

describe('missile feel', () => {
    it('hit rates against ships that hold course, turn, jink and flee, over 400 random worlds each', () => {
        const out: Record<string, Record<string, number>> = {};
        for (const [name, make] of Object.entries(brains)) {
            const n = 400;
            const c = { hit: 0, rock: 0, expired: 0, wall: 0, rockDeath: 0 };
            for (let i = 0; i < n; i++) {
                const end = trial(1000 + i, make());
                if (end === MissileEnd.Ship) c.hit++;
                else if (end === MissileEnd.Rock) c.rock++;
                else if (end === MissileEnd.Wall) c.wall++;
                else if (end === 'rock-death') c.rockDeath++;
                else c.expired++;
            }
            out[name] = { hitPct: Math.round((100 * c.hit) / n), rockPct: Math.round((100 * c.rock) / n), expiredPct: Math.round((100 * c.expired) / n), rockDeathPct: Math.round((100 * c.rockDeath) / n) };
        }
        process.stdout.write(`${JSON.stringify(out)}\n`);
        // At 12 a tick and 2.5° a tick (#79): most ships that don't run are caught; one that runs flat
        // out from the start gets away (a ship's top speed is 17), if it misses the rocks.
        for (const name of ['holds course', 'turns', 'jinks']) expect(out[name].hitPct, name).toBeGreaterThan(55);
        expect(out.flees.hitPct).toBeLessThan(15);
    });
});
