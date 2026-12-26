import { describe, expect, it } from 'vitest';
import { asteroidsNear, isSmallRock, makeField, makeNearIndex } from './asteroids';
import { LifeEvent, RESPAWN_TICKS, killShip, spawnShip, stepPlayer } from './collide';
import {
    BUBBLE_RECHARGE_TICKS, EffectKind, KILL_POINTS, SPARE_UPGRADE_POINTS, Upgrade, absorbedBolt, applyUpgrade, bubbleUp, bubbleUpWith, killingHit, tookBolt, type Effect,
} from './effects';
import { INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST, copyShip, createShip, sameShip, stepShip } from './ship';

const empty = makeNearIndex(makeField(1, 0));

/** Call `fn` if the ship touches a rock at `tick`. */
function asteroidsNearOnce(index: ReturnType<typeof makeNearIndex>, tick: number, s: { x: number; y: number }, fn: () => void): void {
    asteroidsNear(index, tick, s.x, s.y, 20, fn);
}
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
        // A bubble that is down (the up one is in the bubble tests).
        s.bubble = true;
        s.bubbleReadyTick = 200;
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


/** A live flying ship that owns a bubble, up (ready since the start). */
function bubbled() {
    const s = flying();
    applyUpgrade(s, Upgrade.Bubble);
    return s;
}

describe('the bubble', () => {
    it('one bolt pops it and the ship lives; the next within 3 s kills; after 3 s it blocks again', () => {
        const s = bubbled();
        expect(stepPlayer(s, INPUT_THRUST, 111, empty, 1, [bolt(2)])).toBe(LifeEvent.None);
        expect(s).toMatchObject({ alive: true, bubble: true, bubbleReadyTick: 111 + BUBBLE_RECHARGE_TICKS });
        expect(bubbleUp(s, 112)).toBe(false);
        expect(stepPlayer(s, INPUT_THRUST, 112 + 40, empty, 1, [bolt(2)])).toBe(LifeEvent.Killed);
        expect(s.alive).toBe(false);

        const t = bubbled();
        stepPlayer(t, INPUT_THRUST, 111, empty, 1, [bolt(2)]);
        expect(stepPlayer(t, INPUT_THRUST, 111 + BUBBLE_RECHARGE_TICKS, empty, 1, [bolt(2)])).toBe(LifeEvent.None);
        expect(t).toMatchObject({ alive: true, bubbleReadyTick: 111 + 2 * BUBBLE_RECHARGE_TICKS });
    });

    it('is down on the tick before it returns, and up on the exact tick it returns', () => {
        const s = bubbled();
        stepPlayer(s, INPUT_THRUST, 111, empty, 1, [bolt(2)]);
        const late = copyShip(s, createShip(0, 0));
        expect(stepPlayer(s, INPUT_THRUST, 111 + BUBBLE_RECHARGE_TICKS - 1, empty, 1, [bolt(2)])).toBe(LifeEvent.Killed);
        expect(stepPlayer(late, INPUT_THRUST, 111 + BUBBLE_RECHARGE_TICKS, empty, 1, [bolt(2)])).toBe(LifeEvent.None);
        expect(late.alive).toBe(true);
    });

    it('takes one of two bolts landing on one tick, and the other kills, credited to it', () => {
        const effects = [bolt(7), bolt(3)];
        expect(absorbedBolt(effects)).toEqual(bolt(3));
        expect(killingHit(effects, true)).toEqual(bolt(7));
        expect(killingHit(effects, false)).toEqual(bolt(3));
        const s = bubbled();
        expect(stepPlayer(s, INPUT_THRUST, 111, empty, 1, effects)).toBe(LifeEvent.Killed);
        // Two bolts of one shooter: still one is taken and one kills.
        expect(killingHit([bolt(4), bolt(4)], true)).toEqual(bolt(4));
        expect(killingHit([bolt(4)], true)).toBeUndefined();
    });

    it('stops no pierce, and a pierce with a bolt kills whatever the order', () => {
        const s = bubbled();
        expect(stepPlayer(s, 0, 111, empty, 1, [pierce(2)])).toBe(LifeEvent.Killed);
        for (const order of [[bolt(1), pierce(5)], [pierce(5), bolt(1)]]) {
            expect(killingHit(order, true)).toEqual(pierce(5));
            const t = bubbled();
            expect(stepPlayer(t, 0, 111, empty, 1, order)).toBe(LifeEvent.Killed);
        }
        // The bubble can't take a bolt for a pierce from a lower id: the pierce still kills.
        expect(killingHit([pierce(1), bolt(2)], true)).toEqual(pierce(1));
    });

    it('is the same whatever order a tick\'s effects arrive in, result and credit', () => {
        const all = [bolt(7), bolt(3), pierce(5), points(9)];
        const bolts = [bolt(7), bolt(3), bolt(5)];
        for (const set of [all, bolts]) {
            let first: ReturnType<typeof createShip> | undefined;
            let credit: Effect | undefined;
            for (let n = 0; n < 50; n++) {
                const order = set.slice().sort(() => Math.random() - 0.5);
                const s = bubbled();
                const killer = killingHit(order, bubbleUp(s, 111));
                stepPlayer(s, INPUT_THRUST, 111, empty, 1, order);
                if (!first) { first = s; credit = killer; }
                expect(sameShip(s, first)).toBe(true);
                expect(killer).toEqual(credit);
            }
        }
    });

    it('takes a bolt on the tick it is bought, when the upgrade lands with it', () => {
        const s = flying();
        expect(bubbleUpWith(s, 111, [upgrade(Upgrade.Bubble)])).toBe(true);
        expect(stepPlayer(s, 0, 111, empty, 1, [bolt(2), upgrade(Upgrade.Bubble)])).toBe(LifeEvent.None);
        expect(s).toMatchObject({ alive: true, bubble: true, bubbleReadyTick: 111 + BUBBLE_RECHARGE_TICKS });
        const down = bubbled();
        stepPlayer(down, 0, 111, empty, 1, [bolt(2)]);
        expect(bubbleUpWith(down, 112, [])).toBe(false);
        expect(bubbleUpWith(down, 111 + BUBBLE_RECHARGE_TICKS, [])).toBe(true);
    });

    it('is not spent by a spawn-protected ship, which takes no hit at all', () => {
        const s = createShip(0, 0);
        spawnShip(s, empty, 1, 100);
        applyUpgrade(s, Upgrade.Bubble);
        expect(stepPlayer(s, 0, 101, empty, 1, [bolt(2)])).toBe(LifeEvent.None);
        expect(s).toMatchObject({ shielded: true, bubble: true, bubbleReadyTick: 0 });
    });

    it('does not stop a rock bigger than a small one (#112 has the small ones: rammed.test.ts)', () => {
        const rocks = makeNearIndex(makeField(7, 500));
        const s = createShip(0, 0);
        spawnShip(s, rocks, 1, 100);
        applyUpgrade(s, Upgrade.Bubble);
        s.shielded = false;
        // Park the ship on a rock at a later tick.
        let hit = -1;
        let rock = -1;
        for (let t = 101; t < 4000 && hit < 0; t++) {
            asteroidsNear(rocks, t, s.x, s.y, 20, (i) => { hit = t; rock = i; });
        }
        expect(hit).toBeGreaterThan(0);
        expect(isSmallRock(rocks.field, rock)).toBe(false);
        expect(stepPlayer(s, 0, hit, rocks, 1)).toBe(LifeEvent.Died);
        expect(s.bubble).toBe(false);
    });

    it('is lost with the life: death and respawn with it down leave a bare ship, and the dev loadout brings it back up', () => {
        const s = bubbled();
        stepPlayer(s, 0, 111, empty, 1, [bolt(2)]);
        expect(bubbleUp(s, 112)).toBe(false);
        expect(stepPlayer(s, 0, 120, empty, 1, [bolt(2)])).toBe(LifeEvent.Killed);
        expect(s).toMatchObject({ bubble: false, bubbleReadyTick: 0 });
        const back = 120 + RESPAWN_TICKS;
        expect(stepPlayer(s, 0, back, empty, 1, [upgrade(Upgrade.Bubble)])).toBe(LifeEvent.Respawned);
        expect(s).toMatchObject({ bubble: true, bubbleReadyTick: 0 });
        expect(bubbleUp(s, back + 1)).toBe(true);
    });

    it('says which bolt it took from its recharge tick', () => {
        const s = bubbled();
        stepPlayer(s, 0, 111, empty, 1, [bolt(2)]);
        expect(tookBolt(s, 111)).toBe(true);
        expect(tookBolt(s, 110)).toBe(false);
        expect(tookBolt(createShip(0, 0), 111 - BUBBLE_RECHARGE_TICKS)).toBe(false);
    });
});
