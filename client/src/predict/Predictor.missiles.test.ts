/**
 * Missiles in the exhaustive model (Predictor.exhaustive.test.ts, from the attack on #84). The real
 * Predictor against the server's missile rule (worker/src/Missiles.ts `fly`, mirrored here), over every
 * one-way delay D (0-12 ticks) and client lead A (D to D+20), news before or after the client's advance,
 * deaths held or not. Scripts: a missile that hits a still ship, the same ship in its bubble, one a rock
 * stops before it, and one a third ship takes (which the Session marks contested, so it isn't run forward).
 * The server sends what Missiles and World do: snapshots every 2 ticks with the missiles in them, and on a
 * hit the MissileGone that the Session turns into a Pierce on the next tick; a rock's break is heard.
 * Checks: every frame the client still holds equals the server's state at that tick, no snapshot ever
 * disagreed with the prediction, and every death the client showed is one the server has.
 */
import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, EffectKind, NO_EFFECTS, NO_INPUT_LEAD, NO_LOCK, RESPAWN_TICKS, TELEGRAPH_TICKS, asteroidsNear, breakRock, copyMissile, copyShip,
    createShip, launchMissile, makeField, makeNearIndex, moveMissile, outsideWalls, sameShip, shipHitsAsteroid, steerMissile, stepPlayer,
    sweepRocks, sweepShip, MISSILE_LIFE_TICKS, MissileEnd,
    type AsteroidField, type Effect, type MissileState, type NearIndex, type RockContact, type ShipState, type Snapshot,
} from '@stroids/shared';
import { Predictor } from './Predictor';

const YOU = 1;
const SHOOTER = 65000;
const MID = 7;
const LAUNCH = 130;
const N = 260;

const snap = (tick: number, you: ShipState, missiles: MissileState[]): Snapshot => ({
    tick, ackSeq: 0, inputLead: NO_INPUT_LEAD, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, missileReady: 0,
    you: copyShip(you, createShip(0, 0)), others: [], missiles: missiles.map((m) => copyMissile(m, { ...m })),
});

type End = 'ship' | 'rock' | 'other' | 'none';

/** The server's flight of one missile through tick `t` (Missiles.fly, our ship the only one). */
function fly(m: MissileState, s: ShipState, index: NearIndex, t: number, contact: RockContact): { end: End; rock?: number } {
    if (m.target === YOU && !s.alive) m.target = 0;
    if (m.target === YOU) steerMissile(m, s.x, s.y);
    const px = m.x;
    const py = m.y;
    moveMissile(m);
    const shipU = s.alive && !s.shielded && m.shooter !== YOU ? sweepShip(px, py, m, s) : -1;
    const rock = sweepRocks(index, t, px, py, m, contact);
    if (rock.rock >= 0 && (shipU < 0 || rock.u <= shipU)) return { end: 'rock', rock: rock.rock };
    if (shipU >= 0) return { end: 'ship' };
    if (outsideWalls(m.x, m.y) || t - m.born >= MISSILE_LIFE_TICKS) return { end: 'other' };
    return { end: 'none' };
}

/** A launcher `dist` from (x, y) in direction `a` (radians), nose on it. */
function launcher(x: number, y: number, dist: number, a: number): ShipState {
    const l = createShip(Math.fround(x + dist * Math.cos(a)), Math.fround(y + dist * Math.sin(a)));
    l.angle = (Math.round((Math.atan2(y - l.y, x - l.x) / (2 * Math.PI)) * 4096) + 4096) & 4095;
    return l;
}

/** How a missile from `l` at a still ship `s` ends, flown alone on the server's rule, and on what tick. */
function trial(field: AsteroidField, s0: ShipState, l: ShipState): End {
    return flight(field, s0, l).end;
}

function flight(field: AsteroidField, s0: ShipState, l: ShipState): { end: End; tick: number } {
    const index = makeNearIndex(field);
    const s = copyShip(s0, createShip(0, 0));
    const m = launchMissile(MID, SHOOTER, l, YOU, LAUNCH);
    const c: RockContact = { rock: -1, u: 2 };
    for (let t = LAUNCH + 1; t < LAUNCH + MISSILE_LIFE_TICKS + 1; t++) {
        stepPlayer(s, 0, t, index, YOU, NO_EFFECTS);
        const r = fly(m, s, index, t, c);
        if (r.end !== 'none') return { end: r.end, tick: t };
    }
    return { end: 'none', tick: -1 };
}

/** A still ship no rock reaches over the whole run, and a launcher whose missile a rock stops. */
function shelteredScene(field: AsteroidField): { ship: ShipState; from: ShipState } {
    const index = makeNearIndex(field);
    for (let gx = 1500; gx < 8500; gx += 350) {
        for (let gy = 1500; gy < 8500; gy += 350) {
            const s = Object.assign(createShip(gx, gy), { respawnTick: 100 });
            let clear = true;
            for (let t = 100; t <= N && clear; t++) clear = !shipHitsAsteroid(s, index, t);
            if (!clear) continue;
            let near = false;
            asteroidsNear(index, LAUNCH, gx, gy, 300, () => { near = true; });
            if (!near) continue;
            for (let k = 0; k < 24; k++) {
                const l = launcher(gx, gy, 380, (k / 24) * 2 * Math.PI);
                if (trial(field, s, l) === 'rock') return { ship: s, from: l };
            }
        }
    }
    throw new Error('no sheltered scene');
}

/**
 * `bolt`: a laser bolt (from ship 9, telegraphed 15 ticks as Combat does) landing this many ticks
 * after the missile's Pierce does (negative: before it). The two shots of #79's attack: a bolt and a
 * missile on one ship within a few ticks, with and without a bubble, which takes the bolt and not the missile.
 */
interface Script { name: string; rocks: boolean; bubble?: boolean; takenAt?: number; bolt?: number }

const SCRIPTS: Script[] = [
    { name: 'a missile hits a still ship', rocks: false },
    { name: 'a missile hits a ship in its bubble', rocks: false, bubble: true },
    { name: 'a rock stops the missile first', rocks: true },
    { name: 'a third ship takes it (contested)', rocks: false, takenAt: LAUNCH + 12 },
    { name: 'a bolt lands 2 ticks before the missile', rocks: false, bolt: -2 },
    { name: 'a bolt lands on the missile\'s tick', rocks: false, bolt: 0 },
    { name: 'a bolt lands 2 ticks after the missile', rocks: false, bolt: 2 },
    { name: 'in a bubble: a bolt 2 ticks before the missile (the bubble takes it)', rocks: false, bubble: true, bolt: -2 },
    { name: 'in a bubble: a bolt on the missile\'s tick', rocks: false, bubble: true, bolt: 0 },
    { name: 'in a bubble: a bolt 1 tick after the missile', rocks: false, bubble: true, bolt: 1 },
];

function runOne(script: Script, D: number, A: number, deliverFirst: boolean, held: boolean, listen = true, see = true) {
    const sField = script.rocks ? makeField(ASTEROID_SEED) : makeField(1, 0);
    const cField = script.rocks ? makeField(ASTEROID_SEED) : makeField(1, 0);
    let start: ShipState;
    let from: ShipState;
    if (script.rocks) ({ ship: start, from } = shelteredScene(makeField(ASTEROID_SEED)));
    else {
        start = Object.assign(createShip(5000, 5000), { respawnTick: 100 });
        from = launcher(5000, 5000, 320, 2.2);
    }
    if (script.bubble) { start.bubble = true; start.bubbleReadyTick = 0; }
    const sIndex = makeNearIndex(sField);
    const effects = new Map<number, Effect[]>();
    // The bolt: on its landing tick for the server, and its news on its decide tick (landing - 15).
    const boltAt = script.bolt === undefined ? -1 : flight(sField, start, from).tick + 1 + script.bolt;
    const bolt: Effect = { kind: EffectKind.Bolt, value: 9 };
    if (boltAt > 0) effects.set(boltAt, [bolt]);
    const srv = new Map<number, ShipState>();
    const deaths: number[] = [];
    const s = copyShip(start, createShip(0, 0));
    srv.set(100, copyShip(s, createShip(0, 0)));
    const inbox: Array<{ at: number; run: () => void }> = [];
    const pr = new Predictor(() => {});
    pr.setLife(makeNearIndex(cField), YOU);
    pr.deathsHeld = held;
    // What the Session does for a missile another ship is near: it isn't run forward.
    if (script.takenAt !== undefined && listen) pr.contested.add(MID);
    pr.reset(snap(100, s, []));
    let m: MissileState | undefined;
    const contact: RockContact = { rock: -1, u: 2 };
    let ended: End = 'none';
    for (let w = 101; w <= N; w++) {
        if (w === boltAt - TELEGRAPH_TICKS) inbox.push({ at: w + D, run: () => { if (listen) pr.addEffect(boltAt, bolt); } });
        const wasAlive = s.alive;
        stepPlayer(s, 0, w, sIndex, YOU, effects.get(w) ?? NO_EFFECTS);
        if (wasAlive && !s.alive) deaths.push(w);
        // World.step: the ships, then the missiles flying (born before this tick), then any fired.
        if (m && m.born < w) {
            const r = fly(m, s, sIndex, w, contact);
            if (r.end === 'ship') {
                const pierce: Effect = { kind: EffectKind.Pierce, value: m.shooter };
                (effects.get(w + 1) ?? effects.set(w + 1, []).get(w + 1)!).push(pierce);
                inbox.push({ at: w + D, run: () => { if (listen) pr.addEffect(w + 1, pierce); } });
            } else if (r.end === 'rock') {
                const tick = w + TELEGRAPH_TICKS;
                breakRock(sField, r.rock!, tick);
                inbox.push({ at: w + D, run: () => { if (listen) { breakRock(cField, r.rock!, tick); pr.heard(tick); } } });
            }
            if (r.end !== 'none') { ended = r.end; m = undefined; }
        }
        if (w === LAUNCH) m = launchMissile(MID, SHOOTER, from, YOU, w);
        if (m && w === script.takenAt) { ended = 'other'; m = undefined; }
        srv.set(w, copyShip(s, createShip(0, 0)));
        if (w % 2 === 0) { const sn = snap(w, s, m && see ? [m] : []); inbox.push({ at: w + D, run: () => pr.onSnapshot(sn) }); }
        const deliver = () => { while (inbox.length && inbox[0].at <= w) inbox.shift()!.run(); };
        if (deliverFirst) deliver();
        pr.advanceTo(w + A, 0);
        if (!deliverFirst) deliver();
    }
    const frame = (t: number) => (pr as unknown as { frame(t: number): { state: ShipState } | undefined }).frame(t);
    const wrong: number[] = [];
    for (let t = Math.max(101, N + A - 127); t <= N - D; t++) {
        const f = frame(t);
        if (f && !sameShip(f.state, srv.get(t)!)) wrong.push(t);
    }
    // Every death the client showed, on time or late, that the server never had. One shown a tick or two
    // off the server's (a bolt heard late moving a missile's death, say) is the same death, and counts in
    // \`moved\`: a phantom has no server death within the telegraph of it.
    const shown = [...pr.predictedDeaths, ...pr.lateDeaths].filter((t) => t <= N - D);
    const phantom = shown.filter((t) => !deaths.some((d) => Math.abs(d - t) <= TELEGRAPH_TICKS));
    const moved = Math.max(0, ...shown.map((t) => Math.min(...deaths.map((d) => Math.abs(d - t)))));
    return { ended, deaths, wrong, phantom, moved, lifeMispredictions: pr.lifeMispredictions, corrections: pr.corrections, predicted: [...pr.predictedDeaths] };
}

describe('the Predictor against the server\'s missile rule, every delay, lead and order', () => {
    it.for(SCRIPTS)('$name', (script) => {
        let runs = 0;
        const bad: unknown[] = [];
        let onTime = 0;
        let movedMax = 0;
        let first: ReturnType<typeof runOne> | undefined;
        for (let D = 0; D <= 12; D++) {
            for (let A = D; A <= D + 20; A++) {
                for (const deliverFirst of [true, false]) {
                    for (const held of [false, true]) {
                        runs++;
                        const r = runOne(script, D, A, deliverFirst, held);
                        first ??= r;
                        if (r.deaths.length && r.predicted.includes(r.deaths[0])) onTime++;
                        movedMax = Math.max(movedMax, r.moved);
                        // News in time (both shots heard before the client reaches them): the death shows where the server has it.
                        const inTime = D + A < 12 && !held;
                        if (r.wrong.length || r.phantom.length || r.lifeMispredictions || r.corrections || (inTime && r.moved)) bad.push({ D, A, deliverFirst, held, ...r, wrong: r.wrong.slice(0, 5) });
                    }
                }
            }
        }
        expect(bad, JSON.stringify(bad.slice(0, 3))).toEqual([]);
        expect(runs).toBe(13 * 21 * 2 * 2);
        if (movedMax) process.stdout.write(`${JSON.stringify({ script: script.name, movedMax })}\n`);
        // The scene is what its name says: one death, by the missile unless a bolt got there first (then it flies on).
        const hits = script.takenAt === undefined && !script.rocks;
        const boltFirst = script.bolt !== undefined && script.bolt < 0 && !script.bubble;
        expect(first!.ended).toBe(boltFirst ? 'none' : hits ? 'ship' : script.rocks ? 'rock' : 'other');
        expect(first!.deaths.length).toBe(hits ? 1 : 0);
        // A hit is predicted on its tick wherever the launch is heard in time, held deaths aside.
        if (hits) expect(onTime).toBeGreaterThan(0);
    });

    it('has teeth: a client deaf to the missiles goes wrong, and one that runs a taken missile forward shows a phantom', () => {
        const deaf = runOne(SCRIPTS[0], 4, 6, true, false, false, false);
        expect(deaf.lifeMispredictions).toBeGreaterThan(0);
        // Not marked contested, a missile another ship takes is a death the client shows and the server never has,
        // when the launch is heard in time and the taking only after the client has passed the hit.
        const taken = runOne(SCRIPTS[3], 4, 12, true, false, false);
        expect(taken.phantom.length).toBeGreaterThan(0);
    });
});

describe('missileEnds after a replay', () => {
    it('keeps only what the latest replay saw: a hit a later snapshot undoes is forgotten', () => {
        const index = makeNearIndex(makeField(1, 0));
        const start = Object.assign(createShip(5000, 5000), { respawnTick: 100 });
        // The server's still ship at each tick (its score ticks up), to put in the snapshots.
        const at = (t: number) => {
            const s = copyShip(start, createShip(0, 0));
            for (let k = 101; k <= t; k++) stepPlayer(s, 0, k, index, YOU, NO_EFFECTS);
            return s;
        };
        const pr = new Predictor(() => {});
        pr.setLife(index, YOU);
        pr.reset(snap(100, at(100), []));
        pr.advanceTo(LAUNCH + 2, 0);
        // Heard: a missile at 320, chasing us. Run forward 60 ticks, it hits us.
        const m = launchMissile(MID, SHOOTER, launcher(5000, 5000, 320, 2.2), YOU, LAUNCH);
        pr.onSnapshot(snap(LAUNCH + 2, at(LAUNCH + 2), [m]));
        pr.advanceTo(LAUNCH + 62, 0);
        expect(pr.missileEnds.get(MID)).toBe(MissileEnd.Ship);
        // The server's next snapshot has it somewhere else, far off (another ship's push, say): the replay
        // finds it still flying at our tick, so the hit is no longer what prediction last saw.
        const far = { ...m, x: Math.fround(m.x + 1800) };
        pr.onSnapshot(snap(LAUNCH + 4, at(LAUNCH + 4), [far]));
        expect(pr.missiles.map((q) => q.id)).toEqual([MID]);
        expect(pr.missileEnds.has(MID)).toBe(false);
    });
});

describe('pierceAt', () => {
    it('names the shooter on the tick a predicted missile hits us, and nobody on any other', () => {
        const index = makeNearIndex(makeField(1, 0));
        const start = Object.assign(createShip(5000, 5000), { respawnTick: 100 });
        const at = (t: number) => {
            const s = copyShip(start, createShip(0, 0));
            for (let k = 101; k <= t; k++) stepPlayer(s, 0, k, index, YOU, NO_EFFECTS);
            return s;
        };
        const pr = new Predictor(() => {});
        pr.setLife(index, YOU);
        pr.reset(snap(100, at(100), []));
        pr.advanceTo(LAUNCH + 2, 0);
        const m = launchMissile(MID, SHOOTER, launcher(5000, 5000, 320, 2.2), YOU, LAUNCH);
        pr.onSnapshot(snap(LAUNCH + 2, at(LAUNCH + 2), [m]));
        pr.advanceTo(LAUNCH + 62, 0);
        // Dead by it: the Pierce lands the tick after the hit, as the server's MissileGone does.
        expect(pr.state.alive).toBe(false);
        const death = pr.state.respawnTick - RESPAWN_TICKS;
        expect(pr.pierceAt(death - 1)).toBe(SHOOTER);
        for (let t = LAUNCH + 2; t <= LAUNCH + 62; t++) if (t !== death - 1) expect(pr.pierceAt(t), `tick ${t}`).toBe(0);
    });
});
