import { describe, expect, it } from 'vitest';
import { NO_LOCK,
    ASTEROID_SEED, INPUT_LEFT, INPUT_RIGHT, NO_INPUT_LEAD, asteroidAt, copyShip, createShip, makeField, makeNearIndex, shipHitsAsteroid,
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
    const snap: Snapshot = { tick, ackSeq: 0, inputLead, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [] };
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

/**
 * Snapshots every 2 ticks reporting no input from us, while the keys (turning only, so the
 * ship stays parked on the rock's path) change every frame. `applied`: whether the server says
 * it applied them all (ackSeq) or none.
 */
function noLeads(applied: boolean): Session {
    const { ship, hit } = parked();
    const s = new Session(() => {});
    const start = hit - 12;
    s.onWelcome({ you: 1, tick: start, epochMs: 0, seed: ASTEROID_SEED }, 0, 0);
    s.onSnapshot({ tick: start, ackSeq: 0, inputLead: 3, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [] }, 0);
    const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
    let frame = 0;
    for (let k = 1; k <= 8; k++) {
        const at = (k * 2000) / 30;
        for (let now = at - 66; now < at; now += 16) s.frame(now, 16, frame++ % 2 ? INPUT_LEFT : INPUT_RIGHT, pose);
        const you = copyShip(ship, createShip(0, 0));
        you.score = s.predictor.state.score;
        s.onSnapshot({ tick: start + 2 * k, ackSeq: applied ? s.predictor.seq : 0, inputLead: NO_INPUT_LEAD, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you, others: [] }, at);
    }
    for (let now = 540; now < 700; now += 16) s.frame(now, 16, 0, pose);
    expect(s.predictor.tick).toBeGreaterThan(hit);
    return s;
}

describe('Session: snapshots with no input from us (inputs go only on change)', () => {
    it('hold nothing while every input sent has been applied: nothing is awaited', () => {
        expect(noLeads(true).predictor.predictedDeaths.length).toBe(1);
    });

    it('hold deaths as soon as a snapshot passes the tick of an input we sent without applying it', () => {
        const s = noLeads(false);
        expect(s.predictor.predictedDeaths).toEqual([]);
        expect(s.predictor.heldDeaths.length).toBeGreaterThan(0);
    });
});

describe('Session: other ships\' deaths', () => {
    it('a death waits for the snapshot that has the ship dead, so it never plays over a ship drawn alive', () => {
        const s = new Session(() => {}, 0);
        s.onWelcome({ you: 1, tick: 100, epochMs: 0, seed: ASTEROID_SEED }, 0, 0);
        s.onEnter({ id: 2, name: 'b' });
        const b = createShip(5000, 5000);
        const snap = (tick: number, ship: ShipState): Snapshot => ({
            tick, ackSeq: 0, inputLead: 1, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: createShip(0, 0), others: [{ id: 2, ship }],
        });
        s.onSnapshot(snap(100, b), 0);
        s.onDied({ id: 2, tick: 105, x: 5000, y: 5000 });
        const played: number[] = [];
        s.interp.update(106); // the buffer ran dry at 100: B is held there, alive
        s.takeDeaths(106, (d) => played.push(d.tick));
        expect(played).toEqual([]);
        const dead = copyShip(b, createShip(0, 0));
        dead.alive = false;
        dead.respawnTick = 105 + 90;
        s.onSnapshot(snap(106, dead), 0);
        s.takeDeaths(106.5, (d) => played.push(d.tick));
        expect(played).toEqual([105]);
        // And it never waits more than a second.
        s.onDied({ id: 2, tick: 300, x: 0, y: 0 });
        s.takeDeaths(329, (d) => played.push(d.tick));
        expect(played).toEqual([105]);
        s.takeDeaths(330, (d) => played.push(d.tick));
        expect(played).toEqual([105, 300]);
    });
});

describe('Session: drops (#77)', () => {
    const drop = (id: number, openTick = 100, expiryTick = 700) => ({ id, kind: 1 as const, x: 500, y: 600, openTick, expiryTick });

    it('holds the drops it is told of, takes one away when it is taken, and hands the take to the drawing once', () => {
        const s = new Session(() => {});
        s.onDrops([drop(1)]); // before Welcome: ignored
        expect(s.drops.size).toBe(0);
        s.onWelcome({ you: 1, tick: 50, epochMs: 0, seed: ASTEROID_SEED }, 100, 0);
        s.onDrops([drop(1), drop(2)]);
        expect([...s.drops.keys()]).toEqual([1, 2]);
        s.onDropTaken({ id: 1, ship: 7, tick: 120 });
        s.onDropTaken({ id: 9, ship: 7, tick: 120 }); // never heard of: nothing
        expect([...s.drops.keys()]).toEqual([2]);
        const seen: Array<[number, number, number]> = [];
        s.takeTaken((t) => seen.push([t.drop.id, t.ship, t.tick]));
        s.takeTaken((t) => seen.push([t.drop.id, t.ship, t.tick]));
        expect(seen).toEqual([[1, 7, 120]]);
    });

    it('forgets a drop once its own tick is past expiry', () => {
        const { ship } = parked();
        const s = new Session(() => {});
        s.onWelcome({ you: 1, tick: 50, epochMs: 0, seed: ASTEROID_SEED }, 100, 0);
        const snap: Snapshot = { tick: 50, ackSeq: 0, inputLead: 3, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [] };
        s.onSnapshot(snap, 0);
        s.onDrops([drop(1, 40, 60)]);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
        s.frame(16, 16, 0, pose);
        expect(s.drops.has(1)).toBe(true);
        for (let now = 32; now <= 1000; now += 16) s.frame(now, 16, 0, pose);
        expect(s.drops.has(1)).toBe(false);
    });
});
