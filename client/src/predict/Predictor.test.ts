import { describe, expect, it } from 'vitest';
import { NO_LOCK, EffectKind, SHIP_RADIUS, asteroidsNear, breakRock,
    ASTEROID_SEED, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, NO_INPUT_LEAD, TICK_MS, asteroidAt, copyShip, createShip, makeField,
    makeNearIndex, sameShip, shipHitsAsteroid, stepShip,
    type InputBits, type Point, type Snapshot,
} from '@stroids/shared';
import { HEARTBEAT_TICKS, Predictor, SEND_BURST } from './Predictor';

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
    tick, ackSeq: 0, inputLead: NO_INPUT_LEAD, leaderId: 0, leaderScore: 0, lock: NO_LOCK, laserReady: 0, you, others: [], missileReady: 0, missiles: [],
});

/** A predictor for a ship parked in a rock's path from tick 100; `deathAt` is the tick the rock arrives. */
function parked(f = makeField(ASTEROID_SEED)) {
    const ship = parkedInPath(100);
    // Where the rock arrives, found by flying a copy.
    const probe = new Predictor(() => {});
    probe.setLife(makeNearIndex(f), 1);
    probe.reset(snap(100, copyShip(ship, createShip(0, 0))));
    probe.advanceTo(160, 0);
    const deathAt = probe.predictedDeaths[0];
    let rock = -1;
    asteroidsNear(makeNearIndex(f), deathAt, ship.x, ship.y, SHIP_RADIUS, (i) => { rock = i; });
    const pr = new Predictor(() => {});
    pr.setLife(makeNearIndex(f), 1);
    pr.reset(snap(100, ship));
    return { pr, ship, deathAt, rock, field: f };
}

const bolt = { kind: EffectKind.Bolt, value: 9 };

describe('Predictor: effects (#76)', () => {
    it('a bolt heard of before its tick kills on exactly that tick, the first time it is stepped', () => {
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(makeField(1, 0)), 1);
        const ship = createShip(5000, 5000);
        ship.respawnTick = 100;
        pr.reset(snap(100, ship));
        pr.advanceTo(105, 0);
        pr.addEffect(120, bolt);
        pr.advanceTo(140, 0);
        expect(pr.predictedDeaths).toEqual([120]);
        expect(pr.state).toMatchObject({ alive: false, respawnTick: 120 + 90 });
        expect(pr.lateReplays).toBe(0);
    });

    it('while deaths are held a bolt still kills: it is the server\'s own word, never held', () => {
        const { pr, deathAt } = parked();
        pr.deathsHeld = true;
        pr.addEffect(deathAt - 5, bolt);
        pr.advanceTo(160, 0);
        expect(pr.predictedDeaths).toEqual([deathAt - 5]);
        expect(pr.heldDeaths).toEqual([]);
        // And on the very tick a rock would have killed it, held: the bolt kills, by its rule, through the second step.
        const b = parked();
        b.pr.deathsHeld = true;
        b.pr.addEffect(b.deathAt, bolt);
        b.pr.advanceTo(160, 0);
        expect(b.pr.predictedDeaths).toEqual([b.deathAt]);
        expect(b.pr.state.alive).toBe(false);
    });

    it('a bolt heard of after its tick was stepped replays from it at once: the death is late, not missed', () => {
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(makeField(1, 0)), 1);
        const ship = createShip(5000, 5000);
        ship.respawnTick = 100;
        pr.reset(snap(100, ship));
        pr.advanceTo(125, 0);
        expect(pr.state.alive).toBe(true);
        pr.addEffect(120, bolt);
        expect(pr.state).toMatchObject({ alive: false, respawnTick: 120 + 90 });
        expect(pr.predictedDeaths).toEqual([]);
        expect(pr.lateDeaths).toEqual([120]);
        expect(pr.lateReplays).toBe(1);
    });

    it('a rock heard of as broken before it arrives never kills; heard of late, the death it caused is undone at once', () => {
        const a = parked();
        breakRock(a.field, a.rock, a.deathAt - 3);
        a.pr.heard(a.deathAt - 3);
        a.pr.advanceTo(160, 0);
        expect(a.pr.predictedDeaths).toEqual([]);
        expect(a.pr.state.alive).toBe(true);

        const b = parked();
        b.pr.advanceTo(160, 0);
        expect(b.pr.predictedDeaths).toEqual([b.deathAt]);
        // The server broke the rock on the tick it touched us, and we hear of it late.
        breakRock(b.field, b.rock, b.deathAt);
        b.pr.heard(b.deathAt);
        expect(b.pr.state.alive).toBe(true);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: false, shielded: false };
        expect(b.pr.pose(0, 0, 16, pose).alive).toBe(true);
    });

    it('effects heard of are kept through a restart from the server', () => {
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(makeField(1, 0)), 1);
        const ship = createShip(5000, 5000);
        ship.respawnTick = 100;
        pr.reset(snap(100, ship));
        pr.addEffect(130, bolt);
        pr.reset(snap(110, ship)); // a resync
        pr.advanceTo(140, 0);
        expect(pr.predictedDeaths).toEqual([130]);
    });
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

    it('a death held back is stepped again once deaths are not held, even by a snapshot that matches (#67)', () => {
        const ship = parkedInPath(100);
        const pr = new Predictor(() => {});
        pr.setLife(makeNearIndex(field), 1);
        pr.reset(snap(100, ship));
        pr.deathsHeld = true;
        pr.advanceTo(160, 0);
        expect(pr.state.alive).toBe(true); // flown through the rock with grace
        // The server's ship at 110, exactly as predicted: before the hit, so it matches our frame.
        const twin = new Predictor(() => {});
        twin.setLife(makeNearIndex(field), 1);
        twin.reset(snap(100, ship));
        twin.advanceTo(110, 0);
        pr.deathsHeld = false;
        pr.onSnapshot(snap(110, copyShip(twin.state, createShip(0, 0))));
        expect(pr.lastError).toBe(0);
        expect(pr.state.alive).toBe(false);
        expect(pr.heldDeaths.length).toBe(1);
    });

    it('without a field (before Welcome) it only flies', () => {
        const ship = parkedInPath(100);
        const pr = new Predictor(() => {});
        pr.reset(snap(100, ship));
        pr.advanceTo(160, 0);
        expect(pr.state.alive).toBe(true);
    });
});

describe('Predictor: sending only on change', () => {
    interface Sent { seq: number; tick: number; bits: InputBits }
    function flying() {
        const sent: Sent[] = [];
        const pr = new Predictor((seq, tick, bits) => sent.push({ seq, tick, bits }));
        const start = createShip(5000, 5000);
        pr.reset(snap(100, start));
        return { pr, sent, start };
    }
    /** The server's rule: each tick applies the input stamped for it, or repeats the last (dropping any in `lost`). */
    function serverRun(start: ReturnType<typeof createShip>, sent: Sent[], to: number, lost = new Set<number>()) {
        const s = copyShip(start, createShip(0, 0));
        let bits: InputBits = 0;
        let ack = 0;
        for (let t = 101; t <= to; t++) {
            for (const m of sent) if (m.tick === t && !lost.has(m.seq)) { bits = m.bits; ack = m.seq; }
            stepShip(s, bits);
        }
        return { ship: s, ack };
    }

    it('sends on a restart, when the keys change and every 2 s, and nothing else', () => {
        const { pr, sent } = flying();
        pr.advanceTo(130, 0);
        expect(sent.map((m) => m.tick)).toEqual([130]); // the restart's, for the clock: stamped for the live tick, not 101 (see below)
        pr.advanceTo(131, INPUT_THRUST);
        pr.advanceTo(131 + HEARTBEAT_TICKS - 1, INPUT_THRUST);
        expect(sent.map((m) => m.tick)).toEqual([130, 131]);
        pr.advanceTo(131 + HEARTBEAT_TICKS, INPUT_THRUST);
        expect(sent.map((m) => m.tick)).toEqual([130, 131, 131 + HEARTBEAT_TICKS]);
        expect(pr.messagesSent).toBe(3);
    });

    it('keys changing every tick go out at 15/s at most, and prediction matches the server, which repeats the last input', () => {
        const { pr, sent, start } = flying();
        const keys = [INPUT_LEFT, INPUT_THRUST | INPUT_RIGHT, 0, INPUT_THRUST];
        for (let t = 101; t <= 400; t++) {
            pr.nowMs = (t - 100) * TICK_MS;
            pr.advanceTo(t, keys[t % 4]);
        }
        // 300 ticks = 10 s: 150 at 15/s, plus the burst it starts with.
        expect(sent.length).toBeLessThanOrEqual(150 + SEND_BURST);
        expect(sent.length).toBeGreaterThan(140);
        expect(sameShip(serverRun(start, sent, 400).ship, pr.state)).toBe(true);
    });

    it('the cap counts time, not ticks stepped: a clock jumping back and stepping ticks again earns no extra sends', () => {
        const { pr, sent } = flying();
        const keys = [INPUT_LEFT, INPUT_RIGHT];
        // For 10 s, every 100 ms the clock jumps back 30 ticks and steps them again, keys changing each tick.
        for (let i = 0; i < 100; i++) {
            pr.nowMs = i * 100;
            const to = 101 + i * 3 + 30;
            for (let t = pr.tick + 1; t <= to; t++) pr.advanceTo(t, keys[t % 2]);
            pr.unsendAfter(to - 30);
            pr.reset(snap(to - 30));
        }
        expect(sent.length).toBeLessThanOrEqual(150 + SEND_BURST);
    });

    it('stepping many ticks to catch up sends only for the last: the earlier ones are past on the server (#64)', () => {
        const pr = new Predictor((seq, tick, bits) => sent.push({ seq, tick, bits }));
        const sent: { seq: number; tick: number; bits: InputBits }[] = [];
        pr.reset(snap(100)); // the first snapshot: the clock is a round trip ahead of it
        pr.advanceTo(113, INPUT_THRUST);
        expect(sent).toEqual([{ seq: 1, tick: 113, bits: INPUT_THRUST }]);
        // The ticks stepped on the way held the keys the server would, none, and the later ones held the sent keys.
        pr.advanceTo(114, INPUT_THRUST);
        expect(sent.length).toBe(1);
    });

    it('a change dropped as late is found by the snapshot past its tick: replayed as the server ran it, and sent again', () => {
        const { pr, sent, start } = flying();
        pr.advanceTo(110, 0);
        for (let t = 111; t <= 120; t++) pr.advanceTo(t, INPUT_THRUST); // sends THRUST for 111...
        const lost = sent.find((m) => m.tick === 111)!;
        const server = serverRun(start, sent, 115, new Set([lost.seq])); // ...which the server dropped
        pr.onSnapshot({ ...snap(115, server.ship), ackSeq: server.ack });
        // Ticks 116-120 replayed under what the server holds (no thrust), so we match it there...
        expect(sameShip(pr.state, serverRun(start, sent, 120, new Set([lost.seq])).ship)).toBe(true);
        // ...and the next tick sends the keys again.
        pr.advanceTo(121, INPUT_THRUST);
        expect(sent.at(-1)).toMatchObject({ tick: 121, bits: INPUT_THRUST });
        pr.advanceTo(150, INPUT_THRUST);
        expect(sameShip(pr.state, serverRun(start, sent, 150, new Set([lost.seq])).ship)).toBe(true);
    });
});
