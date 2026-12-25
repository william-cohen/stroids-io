import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, DeathCause, MsgType, RESPAWN_TICKS, asteroidAt, createShip, decodeDied, decodeLeader, messageType,
    shipHitsAsteroid, type Point, type ShipState,
} from '@stroids/shared';
import { Lives } from '../src/lives';

interface P { id: number; name: string; ship: ShipState; visible: Set<P> }

function player(id: number, x = 0, y = 0): P {
    return { id, name: `P${id}`, ship: createShip(x, y), visible: new Set() };
}

/** Run ticks [from, to] for `players`, collecting what was sent to whom. */
function run(lives: Lives<P>, players: Map<number, P>, from: number, to: number, sent: Array<{ to: number; tick: number; msg: ArrayBuffer }>) {
    for (let t = from; t <= to; t++) {
        for (const p of players.values()) lives.step(p, 0, t);
        lives.endTick(players, t, (p, msg) => sent.push({ to: p.id, tick: t, msg }));
    }
}

/** A spot a rock reaches at about `tick`, with nothing else on it from `from` until then. */
function rockSpot(lives: Lives<P>, from: number, tick: number): Point {
    const p: Point = { x: 0, y: 0 };
    for (let i = 0; i < lives.index.field.count; i++) {
        asteroidAt(lives.index.field, i, tick, p);
        if (p.x < 1000 || p.x > 9000 || p.y < 1000 || p.y > 9000) continue;
        const s = createShip(p.x, p.y);
        let clear = true;
        for (let t = from; t < tick - 15 && clear; t++) clear = !shipHitsAsteroid(s, lives.index, t);
        if (clear) return { x: p.x, y: p.y };
    }
    throw new Error('none');
}

describe('Lives (the server side of death)', () => {
    it('spawns clear, scores, kills on contact, tells the dead and those who see it, and respawns after 3 s', () => {
        const lives = new Lives<P>(ASTEROID_SEED);
        const a = player(1);
        const b = player(2);
        const far = player(3);
        const players = new Map([[1, a], [2, b], [3, far]]);
        for (const p of players.values()) lives.spawn(p, 100);
        for (const p of players.values()) p.ship.shielded = false; // these players never press a key
        expect(a.ship.alive && !shipHitsAsteroid(a.ship, lives.index, 100)).toBe(true);
        // Put a in a rock's path; b sees a, far doesn't.
        const spot = rockSpot(lives, 101, 200);
        Object.assign(a.ship, { x: Math.fround(spot.x), y: Math.fround(spot.y) });
        b.visible.add(a);
        const sent: Array<{ to: number; tick: number; msg: ArrayBuffer }> = [];
        run(lives, players, 101, 230, sent);
        const died = sent.filter((m) => messageType(m.msg) === MsgType.Died);
        expect(died.map((m) => m.to).sort()).toEqual([1, 2]);
        const d = decodeDied(died[0].msg)!;
        expect(d).toEqual({ id: 1, tick: died[0].tick, x: a.ship.x, y: a.ship.y, killer: 0, cause: DeathCause.Rock });
        expect(a.ship).toMatchObject({ alive: false, score: 0, respawnTick: d.tick + RESPAWN_TICKS });
        expect(b.ship.score).toBe(Math.floor((230 - 100) / 3));
        // Back after exactly 3 s, somewhere clear.
        run(lives, players, 231, d.tick + RESPAWN_TICKS - 1, sent);
        expect(a.ship.alive).toBe(false);
        run(lives, players, d.tick + RESPAWN_TICKS, d.tick + RESPAWN_TICKS, sent);
        expect(a.ship).toMatchObject({ alive: true, score: 0, respawnTick: d.tick + RESPAWN_TICKS });
        expect(lives.stats).toMatchObject({ deaths: 1, respawns: 1, lifeErrors: 0 });
    });

    it('has no leader while every score is 0, then the highest; a tie keeps the leader; changes go to everyone', () => {
        const lives = new Lives<P>(ASTEROID_SEED);
        const a = player(1, 5000, 5000);
        const b = player(2, 5000, 5000);
        const players = new Map([[1, a], [2, b]]);
        const sent: Array<{ to: number; tick: number; msg: ArrayBuffer }> = [];
        const leaders = () => sent.filter((m) => messageType(m.msg) === MsgType.Leader).map((m) => ({ to: m.to, ...decodeLeader(m.msg)! }));
        lives.endTick(players, 1, (p, msg) => sent.push({ to: p.id, tick: 1, msg }));
        expect(lives.leader).toBeUndefined();
        expect(lives.leaderId).toBe(0);
        expect(decodeLeader(lives.leaderMessage())).toEqual({ id: 0, name: '' });
        b.ship.score = 1;
        lives.endTick(players, 2, (p, msg) => sent.push({ to: p.id, tick: 2, msg }));
        expect(lives.leader).toBe(b);
        expect(leaders()).toEqual([{ to: 1, id: 2, name: 'P2' }, { to: 2, id: 2, name: 'P2' }]);
        a.ship.score = 1; // a tie: b keeps it
        lives.endTick(players, 3, (p, msg) => sent.push({ to: p.id, tick: 3, msg }));
        expect(lives.leader).toBe(b);
        a.ship.score = 2;
        lives.endTick(players, 4, (p, msg) => sent.push({ to: p.id, tick: 4, msg }));
        expect(lives.leader).toBe(a);
        expect(lives.leaderScore).toBe(2);
        // The leader dies (score 0): b leads. Then b leaves: nobody (a is 0).
        a.ship.score = 0;
        lives.endTick(players, 5, () => {});
        expect(lives.leader).toBe(b);
        players.delete(2);
        lives.endTick(players, 6, () => {});
        expect(lives.leader).toBeUndefined();
        expect(lives.stats.leaderChanges).toBe(4);
    });

    it('after a skip, a ship a rock jumped onto survives it', () => {
        const lives = new Lives<P>(ASTEROID_SEED);
        const a = player(1);
        lives.spawn(a, 0);
        const spot = rockSpot(lives, 1, 300);
        Object.assign(a.ship, { x: Math.fround(spot.x), y: Math.fround(spot.y) });
        let first = 250;
        while (!shipHitsAsteroid(a.ship, lives.index, first)) first++;
        const players = new Map([[1, a]]);
        lives.skipped(players); // the loop jumped straight to `first`
        run(lives, players, first, first + 150, []);
        expect(a.ship.alive).toBe(true);
        expect(a.ship.grace).toBe(false);
        expect(lives.stats.graceGiven).toBe(1);
    });

    it('a shielded ship that sits still scores 0 and never leads, however long it waits', () => {
        const lives = new Lives<P>(ASTEROID_SEED);
        const a = player(1);
        lives.spawn(a, 0);
        expect(a.ship.shielded).toBe(true);
        const players = new Map([[1, a]]);
        run(lives, players, 1, 30 * 60, []); // a minute, with rocks passing through it
        expect(a.ship).toMatchObject({ alive: true, shielded: true, score: 0 });
        expect(lives.leader).toBeUndefined();
        expect(lives.stats.deaths).toBe(0);
    });

    it('a ship that throws (non-finite) is counted, and the others still step', () => {
        const lives = new Lives<P>(ASTEROID_SEED);
        const bad = player(1);
        bad.ship.x = NaN;
        const good = player(2);
        lives.spawn(good, 0);
        good.ship.shielded = false;
        const errors: unknown[] = [];
        const orig = console.error;
        console.error = (...a: unknown[]) => errors.push(a);
        try {
            run(lives, new Map([[1, bad], [2, good]]), 1, 3, []);
        } finally {
            console.error = orig;
        }
        expect(lives.stats.lifeErrors).toBe(3);
        expect(good.ship.score).toBe(1);
    });
});
