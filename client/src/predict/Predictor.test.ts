import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, NO_INPUT_LEAD, asteroidAt, copyShip, createShip, makeField, makeNearIndex, shipHitsAsteroid,
    type Point, type Snapshot,
} from '@stroids/shared';
import { Predictor } from './Predictor';

const field = makeField(ASTEROID_SEED);

/** A still ship with a rock arriving on it some ticks after `from`. */
function parkedInPath(from: number) {
    const index = makeNearIndex(field);
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < field.count; i++) {
        asteroidAt(field, i, from + 40, p);
        if (p.x < 1000 || p.x > 9000 || p.y < 1000 || p.y > 9000) continue;
        const s = createShip(p.x, p.y);
        s.respawnTick = from;
        let clear = true;
        for (let t = from; t < from + 25 && clear; t++) clear = !shipHitsAsteroid(s, index, t);
        if (clear) return s;
    }
    throw new Error('none');
}

const snap = (tick: number, you = createShip(0, 0)): Snapshot => ({
    tick, ackSeq: 0, inputLead: NO_INPUT_LEAD, leaderId: 0, leaderScore: 0, you, others: [],
});

describe('Predictor: life', () => {
    it('predicts the death on the tick of contact, and undoes it when the server says alive', () => {
        const ship = parkedInPath(100);
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(field), 1);
        pr.reset(snap(100, ship));
        pr.advanceTo(160, 0);
        expect(pr.predictedDeaths.length).toBe(1);
        const died = pr.predictedDeaths[0];
        expect(pr.state.alive).toBe(false);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
        expect(pr.pose(0, 0, 16, pose).alive).toBe(false);

        // The server's view one tick before the hit, but with grace (it had stalled): the ship
        // survives the rock. Replaying from there, it is alive now.
        const server = copyShip(ship, createShip(0, 0));
        server.grace = true;
        server.score = Math.floor((died - 1 - 100) / 3);
        const s = snap(died - 1, server);
        pr.onSnapshot(s);
        expect(pr.lifeMispredictions).toBe(1);
        expect(pr.state.alive).toBe(true);
        expect(pr.pose(0, 0, 16, pose).alive).toBe(true);
        expect(pr.offsetSize()).toBe(0); // no smoothing across a life change
    });

    it('while deaths are held it flies through the rock, and dies only when the server says so', () => {
        const ship = parkedInPath(100);
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(field), 1);
        pr.reset(snap(100, ship));
        pr.deathsHeld = true;
        pr.advanceTo(160, 0);
        expect(pr.predictedDeaths).toEqual([]);
        expect(pr.state.alive).toBe(true);
        // Unheld, a snapshot from before the hit replays it by the server's rules: dead.
        pr.deathsHeld = false;
        pr.onSnapshot(snap(110, copyShip(ship, createShip(0, 0))));
        expect(pr.state.alive).toBe(false);
        expect(pr.predictedDeaths).toEqual([]); // the server's death, not a prediction
    });

    it('without a field (before Welcome) it only flies', () => {
        const ship = parkedInPath(100);
        const pr = new Predictor(() => {});
        pr.reset(snap(100, ship));
        pr.advanceTo(160, 0);
        expect(pr.state.alive).toBe(true);
    });
});
