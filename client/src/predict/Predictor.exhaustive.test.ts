/**
 * Prediction against the server, exhaustively (from the attack on #84): a small model. The real Predictor against
 * the server's rule (stepPlayer with the effects the server lands), over every one-way delay D (0-12
 * ticks) and every client lead A (D to D+20 ticks), news delivered before or after the client's
 * advance, deaths held or not, for each effect script: a bolt, two bolts on one tick, points then a
 * bolt, a bolt on the tick a rock kills, after it, a rock broken under the ship, points on the respawn
 * tick, and with a shield bubble: a bolt taken then one that kills, a bolt on the tick it comes back, one the
 * tick before, two bolts and a pierce on one tick. News is sent on its decide tick (landing - 15) and snapshots every 2 ticks, in order (TCP).
 * Checks: every frame the client still holds equals the server's state at that tick, and no snapshot
 * ever disagreed with the prediction (lifeMispredictions, corrections) while news was on time.
 */
import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, BUBBLE_RECHARGE_TICKS, EffectKind, LifeEvent, NO_EFFECTS, TELEGRAPH_TICKS, isSmallRock, NO_INPUT_LEAD, NO_LOCK, SHIP_RADIUS, asteroidAt, asteroidsNear, breakRock, copyShip,
    Upgrade, applyUpgrade, createShip, makeField, makeNearIndex, sameShip, shipHitsAsteroid, stepPlayer,
    type AsteroidField, type Effect, type Point, type ShipState, type Snapshot,
} from '@stroids/shared';
import { Predictor } from './Predictor';

const snap = (tick: number, you: ShipState): Snapshot => ({
    tick, ackSeq: 0, inputLead: NO_INPUT_LEAD, top: [], yourRank: 0, lock: NO_LOCK, laserReady: 0, you: copyShip(you, createShip(0, 0)), others: [], missileReady: 0, missiles: [],
});

/**
 * A still ship (spawned at 100, unshielded) with a rock arriving on it some ticks later, and that rock. With
 * `size`, the first rock to arrive is alone and that size (small: one a bubble stops, #112).
 */
function parked(field: AsteroidField, size?: 'small' | 'big') {
    const index = makeNearIndex(field);
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < field.count; i++) {
        asteroidAt(field, i, 140, p);
        if (p.x < 1000 || p.x > 9000 || p.y < 1000 || p.y > 9000) continue;
        const s = createShip(p.x, p.y);
        s.respawnTick = 100;
        let clear = true;
        for (let t = 100; t < 125 && clear; t++) clear = !shipHitsAsteroid(s, index, t);
        if (!clear) continue;
        let deathAt = -1;
        for (let t = 125; t < 160 && deathAt < 0; t++) if (shipHitsAsteroid(s, index, t)) deathAt = t;
        if (deathAt < 0) continue;
        let rock = -1;
        let touching = 0;
        asteroidsNear(index, deathAt, s.x, s.y, SHIP_RADIUS, (j) => { rock = j; touching++; });
        if (size && (touching !== 1 || isSmallRock(field, rock) !== (size === 'small'))) continue;
        return { ship: s, deathAt, rock };
    }
    throw new Error('none');
}

interface News { tick: number; effect?: Effect; rock?: number }
interface Script {
    name: string;
    rocks: boolean;
    /** The ship owns a bubble from the start. */
    bubble?: boolean;
    /** The rock that arrives on the parked ship is alone and this size. */
    size?: 'small' | 'big';
    /** The tick the bubble is back on, from when the rock arrives (it was popped before the run). */
    ready?: (deathAt: number) => number;
    news: (deathAt: number, rock: number) => News[];
}

const bolt = (v: number): Effect => ({ kind: EffectKind.Bolt, value: v });
const points = (v: number): Effect => ({ kind: EffectKind.Points, value: v });
const upgrade = (v: number): Effect => ({ kind: EffectKind.Upgrade, value: v });
const pierce = (v: number): Effect => ({ kind: EffectKind.Pierce, value: v });
/** The bubble popped by a bolt landing on tick 130 is back on this tick. */
const BACK = 130 + BUBBLE_RECHARGE_TICKS;

const SCRIPTS: Script[] = [
    { name: 'one bolt', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }] },
    { name: 'two bolts one tick', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 130, effect: bolt(4) }] },
    { name: 'points then bolt', rocks: false, news: () => [{ tick: 130, effect: points(250) }, { tick: 131, effect: bolt(9) }] },
    { name: 'points on the respawn tick', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 220, effect: points(250) }] },
    // Drops (#77): a pickup lands as an Effect 15 ticks after the claim, so it can fall beside anything else.
    { name: 'upgrade alone', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Laser) }] },
    { name: 'upgrade and a bolt on one tick', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Thrusters) }, { tick: 130, effect: bolt(9) }] },
    { name: 'upgrade the tick before a bolt', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Laser) }, { tick: 131, effect: bolt(9) }] },
    { name: 'bolt, then an upgrade on the dead ship', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 131, effect: upgrade(Upgrade.Laser) }] },
    { name: 'two upgrades and points on one tick', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Laser) }, { tick: 130, effect: upgrade(Upgrade.Thrusters) }, { tick: 130, effect: points(100) }] },
    { name: 'upgrade on the respawn tick', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 220, effect: upgrade(Upgrade.Laser) }] },
    { name: 'upgrade on the rock-death tick', rocks: true, news: (d) => [{ tick: d, effect: upgrade(Upgrade.Laser) }] },
    { name: 'bubble: a bolt taken, then one that kills', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 145, effect: bolt(9) }] },
    { name: 'bubble: a bolt on the tick it comes back is taken', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: BACK, effect: bolt(9) }] },
    { name: 'bubble: a bolt the tick before it comes back kills', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: BACK - 1, effect: bolt(9) }] },
    { name: 'bubble: two bolts one tick, one taken and one kills', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 130, effect: bolt(4) }] },
    // A bubble picked up (#77, #78): it lands as an Effect, so it can fall beside a bolt.
    { name: 'bubble picked up, then a bolt it takes', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Bubble) }, { tick: 140, effect: bolt(9) }] },
    { name: 'bubble picked up on the tick of a bolt', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Bubble) }, { tick: 130, effect: bolt(9) }] },
    { name: 'bubble picked up, popped, a second bolt kills', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Bubble) }, { tick: 135, effect: bolt(9) }, { tick: 150, effect: bolt(9) }] },
    { name: 'bubble: a pierce kills through it', rocks: false, bubble: true, news: () => [{ tick: 130, effect: pierce(9) }] },
    { name: 'bubble: points then a bolt taken, then a bolt that kills', rocks: false, bubble: true, news: () => [{ tick: 130, effect: points(250) }, { tick: 131, effect: bolt(9) }, { tick: 150, effect: bolt(9) }] },
    // Several things landing within a few ticks of each other (#90's attack, with #86 and #87).
    { name: 'bubble, second shield pickup (points) on the tick of a bolt', rocks: false, bubble: true, news: () => [{ tick: 130, effect: upgrade(Upgrade.Bubble) }, { tick: 130, effect: bolt(9) }] },
    { name: 'bubble down, second shield pickup (points), then a bolt kills', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 133, effect: upgrade(Upgrade.Bubble) }, { tick: 136, effect: bolt(9) }] },
    { name: 'bubble, volley of three 5 apart with a pierce between', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 133, effect: pierce(4) }, { tick: 135, effect: bolt(9) }, { tick: 140, effect: bolt(9) }] },
    { name: 'bubble, two bolts and a pierce on one tick', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 130, effect: bolt(4) }, { tick: 130, effect: pierce(2) }] },
    { name: 'bubble pickup and a pierce on one tick', rocks: false, news: () => [{ tick: 130, effect: upgrade(Upgrade.Bubble) }, { tick: 130, effect: pierce(9) }] },
    { name: 'pierce, then a bolt and points on the dead ship', rocks: false, news: () => [{ tick: 130, effect: pierce(9) }, { tick: 131, effect: bolt(4) }, { tick: 131, effect: points(250) }] },
    { name: 'bubble back on the tick of a pickup and a bolt', rocks: false, bubble: true, news: () => [{ tick: 130, effect: bolt(9) }, { tick: BACK, effect: upgrade(Upgrade.Bubble) }, { tick: BACK, effect: bolt(4) }] },
    { name: 'upgrade, bolt and points on the respawn tick', rocks: false, news: () => [{ tick: 130, effect: pierce(9) }, { tick: 220, effect: upgrade(Upgrade.Bubble) }, { tick: 220, effect: bolt(4) }, { tick: 220, effect: points(100) }] },
    { name: 'volley of three on a bubble that is picked up between bolts', rocks: false, news: () => [{ tick: 130, effect: bolt(9) }, { tick: 133, effect: upgrade(Upgrade.Bubble) }, { tick: 135, effect: bolt(9) }, { tick: 140, effect: bolt(9) }] },
    { name: 'rock death tick with a pierce and a pickup', rocks: true, news: (d) => [{ tick: d, effect: pierce(9) }, { tick: d, effect: upgrade(Upgrade.Bubble) }] },
    { name: 'rock broken the tick a pierce lands', rocks: true, news: (d, r) => [{ tick: d, rock: r }, { tick: d, effect: pierce(9) }] },
    { name: 'bolt on the rock-death tick', rocks: true, news: (d) => [{ tick: d, effect: bolt(9) }] },
    { name: 'bolt after the rock death', rocks: true, news: (d) => [{ tick: d + 3, effect: bolt(9) }] },
    { name: 'rock broken under the ship, then a bolt', rocks: true, news: (d, r) => [{ tick: d - 2, rock: r }, { tick: d + 5, effect: bolt(9) }] },
    { name: 'rock broken on the death tick', rocks: true, news: (d, r) => [{ tick: d, rock: r }] },
    // A bubble stops a small rock (#112): the server breaks it TELEGRAPH_TICKS later, told like any break.
    { name: 'ram: the bubble stops a small rock', rocks: true, bubble: true, size: 'small', news: () => [] },
    { name: 'ram: no bubble, the small rock kills', rocks: true, size: 'small', news: () => [] },
    { name: 'ram: the bubble does not stop a big rock', rocks: true, bubble: true, size: 'big', news: () => [] },
    { name: 'ram: a shield picked up within 15 ticks of it (points)', rocks: true, bubble: true, size: 'small', news: (d) => [{ tick: d + 5, effect: upgrade(Upgrade.Bubble) }] },
    { name: 'ram: a bolt on the tick of it kills', rocks: true, bubble: true, size: 'small', news: (d) => [{ tick: d, effect: bolt(9) }] },
    { name: 'ram: a bolt a tick after it kills', rocks: true, bubble: true, size: 'small', news: (d) => [{ tick: d + 1, effect: bolt(9) }] },
    { name: 'ram: a bolt took the bubble first, the rock kills', rocks: true, bubble: true, size: 'small', news: (d) => [{ tick: d - 3, effect: bolt(9) }] },
    { name: 'ram: the bubble back on the tick of the touch stops it', rocks: true, bubble: true, size: 'small', ready: (d) => d, news: () => [] },
    { name: 'ram: the bubble back a tick after the touch is too late', rocks: true, bubble: true, size: 'small', ready: (d) => d + 1, news: () => [] },
    { name: 'ram: a rock already due to break by a bolt', rocks: true, bubble: true, size: 'small', news: (d, r) => [{ tick: d + 6, rock: r }] },
    { name: 'ram: killed 3 ticks after, then the respawn', rocks: true, bubble: true, size: 'small', news: (d) => [{ tick: d + 3, effect: pierce(9) }] },
    { name: 'ram: the bubble picked up on the tick of the touch is too late', rocks: true, size: 'small', news: (d) => [{ tick: d, effect: upgrade(Upgrade.Bubble) }] },
];

const N = 260;

function runOne(script: Script, D: number, A: number, deliverFirst: boolean, held: boolean, listen = true) {
    const sField = script.rocks ? makeField(ASTEROID_SEED) : makeField(1, 0);
    const cField = script.rocks ? makeField(ASTEROID_SEED) : makeField(1, 0);
    const start = script.rocks ? parked(sField, script.size) : { ship: Object.assign(createShip(5000, 5000), { respawnTick: 100 }), deathAt: 0, rock: -1 };
    if (script.bubble) applyUpgrade(start.ship, Upgrade.Bubble);
    if (script.ready) start.ship.bubbleReadyTick = script.ready(start.deathAt);
    const news = script.news(start.deathAt, start.rock);
    const sIndex = makeNearIndex(sField);
    // The server: effects by tick, rock breaks into its own field when decided (landing - 15).
    const effects = new Map<number, Effect[]>();
    for (const n of news) if (n.effect) (effects.get(n.tick) ?? effects.set(n.tick, []).get(n.tick)!).push(n.effect);
    const srv = new Map<number, ShipState>();
    const stops: number[] = [];
    const s = copyShip(start.ship, createShip(0, 0));
    srv.set(100, copyShip(s, createShip(0, 0)));
    // Messages: [arriveAtServerTick, deliver]
    const inbox: Array<{ at: number; run: () => void }> = [];
    const pr = new Predictor(() => {});
    pr.setLife(makeNearIndex(cField), 1);
    pr.deathsHeld = held;
    pr.reset(snap(100, s));
    for (let w = 101; w <= N; w++) {
        for (const n of news) {
            if (n.tick - 15 !== w) continue;
            if (n.rock !== undefined) {
                breakRock(sField, n.rock, n.tick);
                inbox.push({ at: w + D, run: () => { if (listen) { breakRock(cField, n.rock!, n.tick); pr.heard(n.tick); } } });
            } else inbox.push({ at: w + D, run: () => { if (listen) pr.addEffect(n.tick, n.effect!); } });
        }
        const e = stepPlayer(s, 0, w, sIndex, 1, effects.get(w) ?? NO_EFFECTS);
        if (e === LifeEvent.Stopped) {
            // World → Combat.rammed: the rock breaks TELEGRAPH_TICKS on, unless it is due to break already.
            const rock = s.rammed;
            const at = w + TELEGRAPH_TICKS;
            stops.push(w);
            if (breakRock(sField, rock, at)) inbox.push({ at: w + D, run: () => { if (listen) { breakRock(cField, rock, at); pr.heard(at); } } });
        }
        srv.set(w, copyShip(s, createShip(0, 0)));
        if (w % 2 === 0) { const sn = snap(w, s); inbox.push({ at: w + D, run: () => pr.onSnapshot(sn) }); }
        const deliver = () => { while (inbox.length && inbox[0].at <= w) inbox.shift()!.run(); };
        if (deliverFirst) deliver();
        pr.advanceTo(w + A, 0);
        if (!deliverFirst) deliver();
    }
    // Every frame the predictor still has, up to N, against the server's.
    const frame = (t: number) => (pr as unknown as { frame(t: number): { state: ShipState } | undefined }).frame(t);
    const wrong: number[] = [];
    for (let t = Math.max(101, N + A - 127); t <= N - D; t++) {
        const f = frame(t);
        if (f && !sameShip(f.state, srv.get(t)!)) wrong.push(t);
    }
    return { wrong, lifeMispredictions: pr.lifeMispredictions, corrections: pr.corrections, late: D + A >= 15, stops, deaths: [...srv.values()].filter((x, i, all) => i > 0 && all[i - 1].alive && !x.alive).length };
}

describe('the Predictor against the server rule, every delay, lead and order', () => {
    it.for(SCRIPTS)('$name', (script) => {
        let runs = 0;
        const bad: unknown[] = [];
        for (let D = 0; D <= 12; D++) {
            for (let A = D; A <= D + 20; A++) {
                for (const deliverFirst of [true, false]) {
                    for (const held of [false, true]) {
                        runs++;
                        const r = runOne(script, D, A, deliverFirst, held);
                        // Held deaths: a rock death is shown only by the server's word, so a correction there is by design.
                        const heldRockCase = held && script.rocks;
                        if (r.wrong.length || (!heldRockCase && (r.lifeMispredictions || r.corrections))) bad.push({ D, A, deliverFirst, held, ...r, wrong: r.wrong.slice(0, 5) });
                    }
                }
            }
        }
        expect(bad, JSON.stringify(bad.slice(0, 3))).toEqual([]);
        expect(runs).toBe(13 * 21 * 2 * 2);
    });

    it('the ram scripts do what they say on the server (#112): stops, and deaths in the run', () => {
        const want: Record<string, [stops: number, deaths: number]> = {
            'ram: the bubble stops a small rock': [1, 0],
            'ram: no bubble, the small rock kills': [0, 1],
            'ram: the bubble does not stop a big rock': [0, 1],
            'ram: a shield picked up within 15 ticks of it (points)': [1, 0],
            // Killed on the tick: no Stopped, so the rock doesn't break.
            'ram: a bolt on the tick of it kills': [0, 1],
            'ram: a bolt a tick after it kills': [1, 1],
            'ram: a bolt took the bubble first, the rock kills': [0, 1],
            'ram: the bubble back on the tick of the touch stops it': [1, 0],
            'ram: the bubble back a tick after the touch is too late': [0, 1],
            'ram: a rock already due to break by a bolt': [1, 0],
            'ram: killed 3 ticks after, then the respawn': [1, 1],
            'ram: the bubble picked up on the tick of the touch is too late': [0, 1],
        };
        for (const script of SCRIPTS.filter((x) => x.name.startsWith('ram:'))) {
            const r = runOne(script, 0, 0, true, false);
            expect([r.stops.length, r.deaths], script.name).toEqual(want[script.name]);
        }
    });

    it('has teeth: a client that ignores the news goes wrong wherever the news changes the outcome', () => {
        const broken: string[] = [];
        for (const script of SCRIPTS) {
            for (let D = 0; D <= 12; D += 4) {
                const r = runOne(script, D, D + 2, true, false, false);
                if (r.wrong.length || r.lifeMispredictions || r.corrections) { broken.push(script.name); break; }
            }
        }
        // A bolt on or after the tick a rock kills changes nothing (the rock comes first), so missing it is harmless;
        // so is a rock broken on the tick a pierce kills (the ship dies on that tick either way).
        expect(broken).toEqual(SCRIPTS.map((x) => x.name).filter((n) => n !== 'bolt on the rock-death tick' && n !== 'bolt after the rock death' && n !== 'upgrade on the rock-death tick' && n !== 'rock death tick with a pierce and a pickup' && n !== 'rock broken the tick a pierce lands'
            // The rock kills before the upgrade lands, so the upgrade changes nothing, as on the rock-death tick.
            && n !== 'ram: the bubble picked up on the tick of the touch is too late'
            // A ram's own ship needs no news of rocks (#112): it is immune to the rock it rammed while its bubble is
            // down, whether it has heard of the break or not (and of any earlier break of that rock).
            && !(n.startsWith('ram:') && SCRIPTS.find((x) => x.name === n)!.news(150, 1).every((x) => !x.effect))));
    });
});
