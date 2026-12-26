/**
 * The rule of #112 in `stepPlayer`: a bubble that is up stops one small rock. A hand-made field of six rocks
 * (sizes go small, medium, big by index), each put where a test wants it, and a still ship.
 */
import { describe, expect, it } from 'vitest';
import { VIEW_RADIUS } from '../constants';
import { SMALL_ROCK_RADIUS, breakRock, isSmallRock, makeField, makeNearIndex, type AsteroidField } from './asteroids';
import { LifeEvent, RESPAWN_TICKS, SHIELD_LINGER_TICKS, lastStep, spawnShip, stepPlayer } from './collide';
import { BUBBLE_RECHARGE_TICKS, EffectKind, KILL_POINTS, SPARE_UPGRADE_POINTS, TELEGRAPH_TICKS, Upgrade, applyUpgrade, killingHit, type Effect } from './effects';
import { createShip, type ShipState } from './ship';

const SMALL = 0;
const MEDIUM = 1;
const BIG = 2;
const SMALL2 = 3;
const X = 5000;
const Y = 5000;

/** Six rocks, all parked far off and still, but those `put` on the ship's point (still too, so they stay). */
function field(...put: number[]): AsteroidField {
    const f = makeField(1, 6);
    for (let i = 0; i < f.count; i++) {
        const on = put.includes(i);
        (f.startX as Float64Array)[i] = (on ? X : 500 + 300 * i) + VIEW_RADIUS;
        (f.startY as Float64Array)[i] = (on ? Y : 500) + VIEW_RADIUS;
        (f.vx as Float64Array)[i] = 0;
        (f.vy as Float64Array)[i] = 0;
    }
    return f;
}

/** A live ship at the point, out of spawn protection, with a bubble (up) unless `bubble` is false. */
function ship(bubble = true): ShipState {
    const s = createShip(X, Y);
    s.respawnTick = 100;
    if (bubble) applyUpgrade(s, Upgrade.Bubble);
    return s;
}

const bolt = (v: number): Effect => ({ kind: EffectKind.Bolt, value: v });

describe('a bubble stops a small rock (#112)', () => {
    it('sizes: a third of the rocks are small, radius 10', () => {
        const f = makeField(7, 300);
        let n = 0;
        for (let i = 0; i < f.count; i++) if (isSmallRock(f, i)) n++;
        expect(n).toBe(100);
        expect(SMALL_ROCK_RADIUS).toBe(10);
        expect(isSmallRock(f, SMALL)).toBe(true);
        expect(isSmallRock(f, MEDIUM) || isSmallRock(f, BIG)).toBe(false);
    });

    it('one small rock: the bubble pops, the ship lives, and that rock is harmless to it while the bubble is down', () => {
        const index = makeNearIndex(field(SMALL));
        const s = ship();
        expect(stepPlayer(s, 0, 200, index, 1)).toBe(LifeEvent.Stopped);
        expect(lastStep.stopped).toBe(SMALL);
        expect(s).toMatchObject({ alive: true, rammed: SMALL, bubble: true, bubbleReadyTick: 200 + BUBBLE_RECHARGE_TICKS });
        // Still sitting on it (the rock is still here: nobody broke it in this test), tick after tick.
        for (let t = 201; t < 200 + BUBBLE_RECHARGE_TICKS; t++) {
            expect(stepPlayer(s, 0, t, index, 1), `tick ${t}`).toBe(LifeEvent.None);
            expect(lastStep.stopped).toBe(-1);
        }
        expect(s.rammed).toBe(SMALL);
        // It scored all along (10 a second).
        expect(s.score).toBeGreaterThan(40);
    });

    it('the bubble back on the tick it returns forgets the rock, and stops it again if it is still there', () => {
        const index = makeNearIndex(field(SMALL));
        const s = ship();
        stepPlayer(s, 0, 200, index, 1);
        const back = 200 + BUBBLE_RECHARGE_TICKS;
        for (let t = 201; t < back; t++) stepPlayer(s, 0, t, index, 1);
        expect(stepPlayer(s, 0, back, index, 1)).toBe(LifeEvent.Stopped);
        expect(s).toMatchObject({ rammed: SMALL, bubbleReadyTick: back + BUBBLE_RECHARGE_TICKS });
    });

    it('a broken rammed rock: the same (the break is what everyone else sees)', () => {
        const f = field(SMALL);
        const index = makeNearIndex(f);
        const s = ship();
        stepPlayer(s, 0, 200, index, 1);
        expect(breakRock(f, SMALL, 200 + TELEGRAPH_TICKS)).toBe(true);
        for (let t = 201; t < 400; t++) expect(stepPlayer(s, 0, t, index, 1)).toBe(LifeEvent.None);
        expect(s.alive).toBe(true);
    });

    it('another rock while the bubble is down kills, small or not', () => {
        for (const other of [SMALL2, MEDIUM, BIG]) {
            const f = field(SMALL);
            const index = makeNearIndex(f);
            const s = ship();
            stepPlayer(s, 0, 200, index, 1);
            // The second rock arrives.
            (f.startX as Float64Array)[other] = X + VIEW_RADIUS;
            (f.startY as Float64Array)[other] = Y + VIEW_RADIUS;
            index.anchor = NaN;
            expect(stepPlayer(s, 0, 205, index, 1), `rock ${other}`).toBe(LifeEvent.Died);
        }
    });

    it('two rocks at once kill: two small, or a small and a bigger one', () => {
        for (const pair of [[SMALL, SMALL2], [SMALL, MEDIUM], [SMALL, BIG]]) {
            const s = ship();
            expect(stepPlayer(s, 0, 200, makeNearIndex(field(...pair)), 1), pair.join('+')).toBe(LifeEvent.Died);
            expect(lastStep.stopped).toBe(-1);
        }
    });

    it('a medium or big rock alone kills through the bubble', () => {
        for (const r of [MEDIUM, BIG]) expect(stepPlayer(ship(), 0, 200, makeNearIndex(field(r)), 1)).toBe(LifeEvent.Died);
    });

    it('no bubble, or a bubble down: a small rock kills as ever', () => {
        expect(stepPlayer(ship(false), 0, 200, makeNearIndex(field(SMALL)), 1)).toBe(LifeEvent.Died);
        const down = ship();
        down.bubbleReadyTick = 201;
        expect(stepPlayer(down, 0, 200, makeNearIndex(field(SMALL)), 1)).toBe(LifeEvent.Died);
    });

    it('the bubble back on the tick of the touch stops it', () => {
        const s = ship();
        s.bubbleReadyTick = 200;
        expect(stepPlayer(s, 0, 200, makeNearIndex(field(SMALL)), 1)).toBe(LifeEvent.Stopped);
    });

    it('spawn protection or grace: the touch costs nothing, and the bubble stays up', () => {
        const index = makeNearIndex(field(SMALL));
        const fresh = createShip(0, 0);
        spawnShip(fresh, makeNearIndex(field()), 1, 100);
        applyUpgrade(fresh, Upgrade.Bubble);
        Object.assign(fresh, { x: X, y: Y });
        expect(fresh.shielded).toBe(true);
        expect(stepPlayer(fresh, 0, 200, index, 1)).toBe(LifeEvent.None);
        expect(fresh).toMatchObject({ alive: true, rammed: -1, bubbleReadyTick: 0 });
        // Its first thrust starts the linger; the hand-over to grace still costs nothing while it touches.
        for (let t = 201; t <= 201 + SHIELD_LINGER_TICKS + 5; t++) stepPlayer(fresh, t === 201 ? 1 : 0, t, index, 1);
        // (It drifted with its one thrust; put it back on the rock, in grace.)
        Object.assign(fresh, { x: X, y: Y, vx: 0, vy: 0, grace: true });
        expect(stepPlayer(fresh, 0, 300, index, 1)).toBe(LifeEvent.None);
        expect(fresh).toMatchObject({ alive: true, rammed: -1, bubbleReadyTick: 0, grace: true });
    });

    it('a bolt landing on the tick of the touch kills: the bubble is spent on the rock, and the credit is the bolt\'s', () => {
        const s = ship();
        expect(stepPlayer(s, 0, 200, makeNearIndex(field(SMALL)), 1, [bolt(9)])).toBe(LifeEvent.Killed);
        expect(lastStep.stopped).toBe(SMALL);
        // What Lives credits: the bubble as the hits met it, down.
        expect(killingHit([bolt(9)], lastStep.stopped < 0)).toEqual(bolt(9));
        expect(s).toMatchObject({ alive: false, rammed: -1, bubble: false });
    });

    it('a shield picked up within 15 ticks is points: the bubble stays down and the rock harmless', () => {
        const index = makeNearIndex(field(SMALL));
        const s = ship();
        stepPlayer(s, 0, 200, index, 1);
        const score = s.score;
        expect(stepPlayer(s, 0, 205, index, 1, [{ kind: EffectKind.Upgrade, value: Upgrade.Bubble }])).toBe(LifeEvent.None);
        expect(s.score).toBeGreaterThanOrEqual(score + SPARE_UPGRADE_POINTS);
        expect(s).toMatchObject({ rammed: SMALL, bubbleReadyTick: 200 + BUBBLE_RECHARGE_TICKS });
        for (let t = 206; t < 230; t++) expect(stepPlayer(s, 0, t, index, 1)).toBe(LifeEvent.None);
    });

    it('a bolt while the bubble is down from a rock kills; points and upgrades still land on the tick of a ram', () => {
        const index = makeNearIndex(field(SMALL));
        const s = ship();
        expect(stepPlayer(s, 0, 200, index, 1, [{ kind: EffectKind.Points, value: KILL_POINTS }])).toBe(LifeEvent.Stopped);
        expect(s.score).toBeGreaterThanOrEqual(KILL_POINTS);
        expect(stepPlayer(s, 0, 210, index, 1, [bolt(4)])).toBe(LifeEvent.Killed);
    });

    it('death and respawn forget the rock', () => {
        const index = makeNearIndex(field(SMALL));
        const s = ship();
        stepPlayer(s, 0, 200, index, 1);
        stepPlayer(s, 0, 203, index, 1, [{ kind: EffectKind.Pierce, value: 4 }]);
        expect(s).toMatchObject({ alive: false, rammed: -1 });
        expect(stepPlayer(s, 0, 203 + RESPAWN_TICKS, index, 1)).toBe(LifeEvent.Respawned);
        expect(s.rammed).toBe(-1);
    });
});
