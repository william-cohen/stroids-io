import { describe, expect, it } from 'vitest';
import { makeField, makeNearIndex } from './asteroids';
import { LifeEvent, RESPAWN_TICKS, killShip, spawnShip, stepPlayer } from './collide';
import {
    EffectKind, KILL_POINTS, SPARE_UPGRADE_POINTS, Upgrade, applyUpgrade, killingHit, type Effect,
} from './effects';
import { INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST, copyShip, createShip, sameShip, stepShip } from './ship';

const empty = makeNearIndex(makeField(1, 0));
const bolt = (from: number): Effect => ({ kind: EffectKind.Bolt, value: from });
const pierce = (from: number): Effect => ({ kind: EffectKind.Pierce, value: from });
const points = (n: number): Effect => ({ kind: EffectKind.Points, value: n });
const upgrade = (u: number): Effect => ({ kind: EffectKind.Upgrade, value: u });

/** A live, unprotected ship in an empty sky, flying. */
function flying() {
    const s = createShip(5000, 5000, 300);
    spawnShip(s, empty, 1, 100);
    s.shielded = false;
    for (let t = 101; t <= 110; t++) stepPlayer(s, INPUT_THRUST, t, empty, 1);
    return s;
}

describe('effects in stepPlayer', () => {
    it('a bolt kills after the ship has flown its tick, and takes the loadout with it', () => {
        const s = flying();
        s.lasers = 3;
        s.bubble = true;
        const flown = copyShip(s, createShip(0, 0));
        stepShip(flown, INPUT_THRUST);
        expect(stepPlayer(s, INPUT_THRUST, 111, empty, 1, [bolt(9)])).toBe(LifeEvent.Killed);
        expect(s).toMatchObject({ alive: false, respawnTick: 111 + RESPAWN_TICKS, score: 0, x: flown.x, y: flown.y, lasers: 1, bubble: false });
    });

    it('grace stops rocks, not bolts: a hit is the server\'s own word', () => {
        const s = flying();
        s.grace = true;
        expect(stepPlayer(s, 0, 111, empty, 1, [bolt(2)])).toBe(LifeEvent.Killed);
        const p = flying();
        p.grace = true;
        expect(stepPlayer(p, 0, 111, empty, 1, [pierce(2)])).toBe(LifeEvent.Killed);
    });

    it('spawn protection stops hits (a landing pushed back by a stall could meet a fresh spawn)', () => {
        const s = createShip(0, 0);
        spawnShip(s, empty, 1, 100);
        expect(s.shielded).toBe(true);
        expect(stepPlayer(s, 0, 101, empty, 1, [bolt(2), pierce(3)])).toBe(LifeEvent.None);
        expect(s.alive).toBe(true);
    });

    it('a dead ship ignores effects, and takes its upgrades and points on the tick it respawns', () => {
        const s = flying();
        killShip(s, 200);
        const dead = copyShip(s, createShip(0, 0));
        expect(stepPlayer(s, 0, 201, empty, 1, [bolt(2), upgrade(Upgrade.Laser), points(5)])).toBe(LifeEvent.None);
        expect(sameShip(s, dead)).toBe(true);
        expect(stepPlayer(s, 0, 200 + RESPAWN_TICKS, empty, 1, [upgrade(Upgrade.Laser), upgrade(Upgrade.Bubble), points(5), bolt(3)])).toBe(LifeEvent.Respawned);
        expect(s).toMatchObject({ alive: true, shielded: true, lasers: 2, bubble: true, score: 5 });
    });

    it('points add to the score, and an upgrade at its limit is worth points instead', () => {
        const s = flying();
        const before = s.score;
        stepPlayer(s, 0, 111, empty, 1, [points(KILL_POINTS)]);
        expect(s.score).toBe(before + KILL_POINTS + ((111 - 100) % 3 === 0 ? 1 : 0));
        const b = createShip(0, 0);
        for (let i = 0; i < 4; i++) applyUpgrade(b, Upgrade.Laser);
        for (let i = 0; i < 4; i++) applyUpgrade(b, Upgrade.Thrusters);
        for (let i = 0; i < 2; i++) applyUpgrade(b, Upgrade.Bubble);
        for (let i = 0; i < 2; i++) applyUpgrade(b, Upgrade.Missile);
        expect(b).toMatchObject({ lasers: 3, thrusters: 3, bubble: true, missile: true, score: 5 * SPARE_UPGRADE_POINTS });
    });

    it('comes out the same whatever order the effects of one tick are in', () => {
        const all = [bolt(7), upgrade(Upgrade.Laser), points(250), bolt(3), upgrade(Upgrade.Laser), upgrade(Upgrade.Laser), pierce(5), upgrade(Upgrade.Missile), points(100)];
        const gains = all.filter((e) => e.kind === EffectKind.Upgrade || e.kind === EffectKind.Points);
        for (const set of [all, gains]) {
            let first: ReturnType<typeof createShip> | undefined;
            let event: number | undefined;
            for (let n = 0; n < 50; n++) {
                const order = set.slice().sort(() => Math.random() - 0.5);
                const s = flying();
                s.lasers = 2;
                const e = stepPlayer(s, INPUT_THRUST, 111, empty, 1, order);
                if (!first) { first = s; event = e; }
                expect(sameShip(s, first)).toBe(true);
                expect(e).toBe(event);
            }
        }
    });

    it('credits the kill to the lowest shooter id among the hits of one tick, whatever their order', () => {
        expect(killingHit([bolt(9), pierce(4), bolt(5)])).toEqual(pierce(4));
        expect(killingHit([bolt(4), pierce(4)])).toEqual(bolt(4));
        expect(killingHit([pierce(4), bolt(4)])).toEqual(bolt(4));
        expect(killingHit([points(1), upgrade(Upgrade.Laser)])).toBeUndefined();
    });

    it('the fire bits never change flight', () => {
        const a = flying();
        const b = copyShip(a, createShip(0, 0));
        for (let t = 111; t < 200; t++) {
            stepPlayer(a, INPUT_THRUST, t, empty, 1);
            stepPlayer(b, INPUT_THRUST | INPUT_FIRE_LASER | INPUT_FIRE_MISSILE, t, empty, 1);
        }
        expect(sameShip(a, b)).toBe(true);
    });
});
