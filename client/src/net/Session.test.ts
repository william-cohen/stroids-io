import { describe, expect, it } from 'vitest';
import { NO_LOCK,
    ASTEROID_SEED, INPUT_LEFT, INPUT_RIGHT, NO_EFFECTS, NO_INPUT_LEAD, MissileEnd, asteroidAt, copyShip, createShip, launchMissile, makeField,
    makeNearIndex, moveMissile, shipHitsAsteroid, steerMissile, stepPlayer, sweepRocks, sweepShip,
    type Point, type RockContact, type ShipState, type Snapshot,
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
    const snap: Snapshot = { tick, ackSeq: 0, inputLead, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [], missileReady: 0, missiles: [] };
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
    s.onSnapshot({ tick: start, ackSeq: 0, inputLead: 3, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [], missileReady: 0, missiles: [] }, 0);
    const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
    let frame = 0;
    for (let k = 1; k <= 8; k++) {
        const at = (k * 2000) / 30;
        for (let now = at - 66; now < at; now += 16) s.frame(now, 16, frame++ % 2 ? INPUT_LEFT : INPUT_RIGHT, pose);
        const you = copyShip(ship, createShip(0, 0));
        you.score = s.predictor.state.score;
        s.onSnapshot({ tick: start + 2 * k, ackSeq: applied ? s.predictor.seq : 0, inputLead: NO_INPUT_LEAD, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you, others: [], missileReady: 0, missiles: [] }, at);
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
            tick, ackSeq: 0, inputLead: 1, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: createShip(0, 0), others: [{ id: 2, ship }], missileReady: 0, missiles: [],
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

describe('Session: view lag (#88)', () => {
    it('sends with every input how far behind the predicted tick it draws other ships', () => {
        const sent: { tick: number; viewLag: number }[] = [];
        const s = new Session((_seq, tick, _bits, viewLag) => sent.push({ tick, viewLag }), 0);
        const ship = createShip(5000, 5000);
        s.onWelcome({ you: 1, tick: 1000, epochMs: 0, seed: ASTEROID_SEED }, 100, 0);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
        let bits = 0;
        for (let now = 0, tick = 1000; now <= 2000; now += 16) {
            if (now % 66 < 16) {
                const snap: Snapshot = { tick, ackSeq: 0, inputLead: 2, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: copyShip(ship, createShip(0, 0)), others: [], missileReady: 0, missiles: [] };
                s.onSnapshot(snap, now);
                tick += 2;
            }
            bits ^= INPUT_LEFT; // a new input every frame
            s.frame(now, 16, bits, pose);
            const lag = s.clock.tick - s.clock.interpTick(now);
            expect(s.viewLag).toBeCloseTo(Math.max(0, lag), 9);
        }
        expect(sent.length).toBeGreaterThan(5); // the send cap allows a few a second
        // A round trip of 100 ms (3 ticks), the lead and the interp delay: several ticks, never negative.
        const last = sent[sent.length - 1].viewLag;
        expect(last).toBeGreaterThan(3);
        expect(last).toBeLessThan(15);
        expect(Math.min(...sent.map((x) => x.viewLag))).toBeGreaterThanOrEqual(0);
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
        const snap: Snapshot = { tick: 50, ackSeq: 0, inputLead: 3, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: ship, others: [], missileReady: 0, missiles: [] };
        s.onSnapshot(snap, 0);
        s.onDrops([drop(1, 40, 60)]);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
        s.frame(16, 16, 0, pose);
        expect(s.drops.has(1)).toBe(true);
        for (let now = 32; now <= 1000; now += 16) s.frame(now, 16, 0, pose);
        expect(s.drops.has(1)).toBe(false);
    });
});

describe('Session: the top 3', () => {
    /** A session for ship 1, and a way to deliver snapshots naming `top` with `yourRank` (and our own score on our ship). */
    function setup() {
        const s = new Session(() => {}, 0);
        s.onWelcome({ you: 1, tick: 100, epochMs: 0, seed: ASTEROID_SEED }, 0, 0);
        let tick = 100;
        const snapshot = (top: { id: number; score: number }[], yourRank: number, yourScore = 0) => {
            const you = createShip(0, 0);
            you.score = yourScore;
            tick += 2;
            s.onSnapshot({ tick, ackSeq: 0, inputLead: 1, top, yourRank, lock: NO_LOCK, laserReady: 0, you, others: [], missileReady: 0, missiles: [] }, 0);
        };
        return { s, snapshot };
    }

    it('shows nothing before any snapshot, and nothing while nobody has a score', () => {
        const { s, snapshot } = setup();
        expect(s.topNow()).toEqual([]);
        snapshot([], 0);
        expect(s.topNow()).toEqual([]);
    });

    it('shows the rows best first with their names, ranks and scores', () => {
        const { s, snapshot } = setup();
        s.onTop({ entries: [{ id: 5, name: 'Eve' }, { id: 2, name: 'Bo' }, { id: 9, name: 'Cy' }] });
        snapshot([{ id: 5, score: 300 }, { id: 2, score: 200 }, { id: 9, score: 100 }], 0);
        expect(s.topNow()).toEqual([
            { rank: 1, id: 5, name: 'Eve', score: 300, you: false },
            { rank: 2, id: 2, name: 'Bo', score: 200, you: false },
            { rank: 3, id: 9, name: 'Cy', score: 100, you: false },
        ]);
    });

    it('never shows a row whose name has not come: a snapshot may name the old set after a Top for the new one', () => {
        const { s, snapshot } = setup();
        s.onTop({ entries: [{ id: 5, name: 'Eve' }, { id: 2, name: 'Bo' }] });
        snapshot([{ id: 5, score: 30 }, { id: 2, score: 20 }], 0);
        expect(s.topNow().map((r) => r.name)).toEqual(['Eve', 'Bo']);
        // The new set's Top comes first, then a snapshot still naming the old set: its names are still known.
        s.onTop({ entries: [{ id: 7, name: 'Dee' }, { id: 5, name: 'Eve' }, { id: 2, name: 'Bo' }] });
        snapshot([{ id: 5, score: 31 }, { id: 2, score: 21 }], 0);
        expect(s.topNow().map((r) => [r.id, r.name])).toEqual([[5, 'Eve'], [2, 'Bo']]);
        // Then the snapshot with the new set.
        snapshot([{ id: 7, score: 40 }, { id: 5, score: 32 }, { id: 2, score: 22 }], 0);
        expect(s.topNow().map((r) => [r.rank, r.id, r.name])).toEqual([[1, 7, 'Dee'], [2, 5, 'Eve'], [3, 2, 'Bo']]);
        // A row with a name that never came is left out, not shown as an id, and the others keep their ranks.
        snapshot([{ id: 7, score: 41 }, { id: 88, score: 33 }, { id: 2, score: 23 }], 0);
        expect(s.topNow().map((r) => [r.rank, r.id, r.name])).toEqual([[1, 7, 'Dee'], [3, 2, 'Bo']]);
        // Before the first Top of all, nothing at all.
        const fresh = setup();
        fresh.snapshot([{ id: 5, score: 30 }], 0);
        expect(fresh.s.topNow()).toEqual([]);
    });

    it('keeps the names of the last few sets only', () => {
        const { s, snapshot } = setup();
        s.onTop({ entries: [{ id: 1000, name: 'Old' }] });
        for (let i = 0; i < 6; i++) s.onTop({ entries: [{ id: 10 + 3 * i, name: `a${i}` }, { id: 11 + 3 * i, name: `b${i}` }, { id: 12 + 3 * i, name: `c${i}` }] });
        snapshot([{ id: 1000, score: 5 }, { id: 10 + 15, score: 4 }], 0);
        expect(s.topNow().map((r) => r.id)).toEqual([25]); // the newest set's name is known, the one from six sets ago is not
    });

    it('adds our own row when we are outside the three, with our predicted score', () => {
        const { s, snapshot } = setup();
        s.onTop({ entries: [{ id: 5, name: 'Eve' }, { id: 2, name: 'Bo' }, { id: 9, name: 'Cy' }] });
        s.ownName = 'me';
        snapshot([{ id: 5, score: 300 }, { id: 2, score: 200 }, { id: 9, score: 100 }], 7, 40);
        const rows = s.topNow();
        expect(rows).toHaveLength(4);
        expect(rows[3]).toEqual({ rank: 7, id: 1, name: 'me', score: s.predictor.state.score, you: true });
        expect(rows.slice(0, 3).every((r) => !r.you)).toBe(true);
        // Rank 4, right below the three: our row follows them. A name left out of the three doesn't move it.
        snapshot([{ id: 5, score: 300 }, { id: 2, score: 200 }, { id: 77, score: 100 }], 4, 40);
        expect(s.topNow().map((r) => [r.rank, r.id, r.you])).toEqual([[1, 5, false], [2, 2, false], [4, 1, true]]);
        // No score, no rank, no row.
        snapshot([{ id: 5, score: 300 }], 0, 0);
        expect(s.topNow().map((r) => r.id)).toEqual([5]);
    });

    it('marks our own row inside the three, and shows our predicted score rather than the older one in the snapshot', () => {
        const { s, snapshot } = setup();
        s.onTop({ entries: [{ id: 5, name: 'Eve' }, { id: 1, name: 'me' }] });
        snapshot([{ id: 5, score: 300 }, { id: 1, score: 250 }], 2, 250);
        s.predictor.state.score = 270; // ten ticks of survival since: what we predict
        const rows = s.topNow();
        expect(rows).toEqual([
            { rank: 1, id: 5, name: 'Eve', score: 300, you: false },
            { rank: 2, id: 1, name: 'me', score: 270, you: true },
        ]);
        // Not added a second time.
        expect(rows.filter((r) => r.you)).toHaveLength(1);
        // Outside the three, the same predicted score.
        snapshot([{ id: 5, score: 300 }], 5, 250);
        s.predictor.state.score = 280;
        expect(s.topNow()[1]).toMatchObject({ rank: 5, id: 1, score: 280, you: true });
    });
});

/**
 * #79's recheck: a missile prediction has already run into us, and a snapshot from before the hit
 * then shows another ship near its path. Marking it contested then would drop it from the replay
 * and draw us alive again until the server's word put the death back: a real death shown, taken
 * back, shown again. Direct, with no world seed to find the case.
 */
describe('Session: a missile we have already died to', () => {
    it('is not contested by an older snapshot: the death it drew stays', () => {
        const index = makeNearIndex(field);
        const YOU = 1, SHOOTER = 9, OTHER = 3, MID = 5;
        // A still ship no rock touches for 4 s, and a launcher 320 off whose missile reaches it with no rock between.
        const T0 = 2000, L = T0 + 4;
        let ship: ShipState | undefined;
        let from: ShipState | undefined;
        let hitTick = -1;
        search: for (let gx = 1500; gx < 8500; gx += 400) {
            for (let gy = 1500; gy < 8500; gy += 400) {
                const s = Object.assign(createShip(gx, gy), { respawnTick: T0 - 200 });
                let clear = true;
                for (let t = T0; t <= T0 + 120 && clear; t++) clear = !shipHitsAsteroid(s, index, t);
                if (!clear) continue;
                for (let k = 0; k < 8; k++) {
                    const a = (k / 8) * 2 * Math.PI;
                    const l = createShip(Math.fround(gx + 320 * Math.cos(a)), Math.fround(gy + 320 * Math.sin(a)));
                    l.angle = (Math.round((Math.atan2(gy - l.y, gx - l.x) / (2 * Math.PI)) * 4096) + 4096) & 4095;
                    const m = launchMissile(MID, SHOOTER, l, YOU, L);
                    const c: RockContact = { rock: -1, u: 2 };
                    for (let t = L + 1; t < L + 60; t++) {
                        steerMissile(m, s.x, s.y);
                        const px = m.x, py = m.y;
                        moveMissile(m);
                        if (sweepRocks(index, t, px, py, m, c).rock >= 0) break;
                        if (sweepShip(px, py, m, s) >= 0) { hitTick = t; break; }
                    }
                    if (hitTick > 0) { ship = s; from = l; break search; }
                }
            }
        }
        expect(ship, 'a clear scene').toBeDefined();
        // The server: our ship still (its score ticking up), the missile flown by Missiles' rule.
        const you = (t: number) => {
            const s = copyShip(ship!, createShip(0, 0));
            for (let k = T0 + 1; k <= t; k++) stepPlayer(s, 0, k, index, YOU, NO_EFFECTS);
            return s;
        };
        const missileAt = (t: number) => {
            const m = launchMissile(MID, SHOOTER, from!, YOU, L);
            for (let k = L + 1; k <= t; k++) { steerMissile(m, ship!.x, ship!.y); moveMissile(m); }
            return m;
        };
        const sess = new Session(() => {});
        const snapAt = (t: number, others: Snapshot['others']): Snapshot => ({
            // Every input we sent applied in time: nothing for the Session to hold deaths for.
            tick: t, ackSeq: sess.predictor.seq, inputLead: 3, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, missileReady: 0,
            you: you(t), others, missiles: t >= L ? [missileAt(t)] : [],
        });

        const s = sess;
        s.onWelcome({ you: YOU, tick: T0, epochMs: 0, seed: ASTEROID_SEED }, 60, 0);
        s.onSnapshot(snapAt(T0, []), 0);
        const pose = { x: 0, y: 0, angle: 0, thrusting: false, alive: true, shielded: false };
        let now = 0;
        // Snapshots every 2 ticks, 3 behind our prediction, as the server's would come: none past the
        // last before the hit, which is the one that meets another ship.
        let next = T0 + 2;
        const last = hitTick - 1 - ((hitTick - 1 - T0) % 2);
        const until = (tick: number) => {
            while (s.predictor.tick < tick) {
                s.frame((now += 16), 16, 0, pose);
                while (next < last && s.predictor.tick >= next + 3) { s.onSnapshot(snapAt(next, []), now); next += 2; }
            }
        };
        until(hitTick + 1);
        // Run forward from the launch, the missile has hit us: the death is drawn.
        expect(s.predictor.missileEnds.get(MID)).toBe(MissileEnd.Ship);
        expect(s.predictor.state.alive).toBe(false);
        expect(next).toBe(last);
        // Now the snapshot from before the hit, with another ship right on the missile's path.
        const m = missileAt(last), y = you(last);
        const other = copyShip(y, createShip(0, 0));
        other.x = Math.fround((m.x + y.x) / 2);
        other.y = Math.fround((m.y + y.y) / 2);
        s.onSnapshot(snapAt(last, [{ id: OTHER, ship: other }]), now);
        expect(s.predictor.contested.has(MID)).toBe(false);
        expect(s.predictor.state.alive).toBe(false);
        expect(s.predictor.lifeMispredictions).toBe(0);
    });
});
