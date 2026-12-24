import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, asteroidAt, createShip, makeField, makeNearIndex, shipHitsAsteroid,
    type Point, type ShipState, type Snapshot,
} from '@stroids/shared';
import { Session } from './Session';

const field = makeField(ASTEROID_SEED);

/** A still ship and the tick a rock first touches it. */
function parked(): { ship: ShipState; hit: number } {
    const index = makeNearIndex(field);
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < field.count; i++) {
        asteroidAt(field, i, 1040, p);
        if (p.x < 1000 || p.x > 9000 || p.y < 1000 || p.y > 9000) continue;
        const ship = createShip(p.x, p.y);
        ship.respawnTick = 900;
        let hit = 1000;
        while (hit < 1040 && !shipHitsAsteroid(ship, index, hit)) hit++;
        if (hit > 1000) return { ship, hit };
    }
    throw new Error('none');
}

/** A session told the ship sits 3 ticks from a rock, by a snapshot reporting `inputLead`; then 0.1 s of frames. */
function run(inputLead: number): Session {
    const { ship, hit } = parked();
    const s = new Session(() => {});
    const tick = hit - 3;
    s.onWelcome({ you: 1, tick, epochMs: 0, seed: ASTEROID_SEED }, 100, 0);
    const snap: Snapshot = { tick, ackSeq: 0, inputLead, leaderId: 0, leaderScore: 0, you: ship, others: [] };
    s.onSnapshot(snap, 0);
    const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
    for (let now = 16; now <= 100; now += 16) s.frame(now, 16, 0, pose);
    expect(s.predictor.tick).toBeGreaterThan(hit);
    return s;
}

describe('Session: holding predicted deaths', () => {
    it('predicts the death when our inputs reach the server in time', () => {
        expect(run(3).predictor.predictedDeaths.length).toBe(1);
    });

    it('holds it for a round trip after the server says an input of ours came late', () => {
        const s = run(-2);
        expect(s.predictor.predictedDeaths).toEqual([]);
        expect(s.predictor.state.alive).toBe(true); // flying through, until the server says
    });
});
