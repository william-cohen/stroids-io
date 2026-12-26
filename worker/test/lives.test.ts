import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, DeathCause, MsgType, RESPAWN_TICKS, asteroidAt, createShip, decodeDied, decodeTop, messageType,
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

    describe('the top 3', () => {
        /** A Lives with players 1..n (named P1..Pn), a log of what was sent, and a way to end a tick with some scores. */
        function rig(n: number) {
            const lives = new Lives<P>(ASTEROID_SEED);
            const list = Array.from({ length: n }, (_, i) => player(i + 1));
            // In reverse id order, so that a tie broken by id is not one broken by the order the players are walked in.
            const players = new Map(list.slice().reverse().map((p) => [p.id, p]));
            const sent: Array<{ to: number; tick: number; msg: ArrayBuffer }> = [];
            let tick = 0;
            return {
                lives, list, players, sent,
                /** Give scores by player id, end a tick, and say who is in the top 3 in order. */
                tick(scores: Record<number, number> = {}): number[] {
                    for (const [id, score] of Object.entries(scores)) players.get(Number(id))!.ship.score = score;
                    const t = ++tick;
                    lives.endTick(players, t, (p, msg) => sent.push({ to: p.id, tick: t, msg }));
                    return lives.top.map((p) => p.id);
                },
                tops: () => sent.filter((m) => messageType(m.msg) === MsgType.Top).map((m) => ({ to: m.to, tick: m.tick, ...decodeTop(m.msg)! })),
            };
        }
        const ids = (t: { entries: { id: number }[] }) => t.entries.map((e) => e.id);
        const tos = (ts: { to: number }[]) => ts.map((t) => t.to).sort((a, b) => a - b);

        it('ranks only ships with a score above 0, highest first', () => {
            const r = rig(5);
            expect(r.tick()).toEqual([]);
            expect(r.list.map((p) => r.lives.rankOf(p))).toEqual([0, 0, 0, 0, 0]);
            expect(r.tick({ 3: 10, 5: 30, 1: 20, 2: 0 })).toEqual([5, 1, 3]);
            expect(r.lives.topRows).toEqual([{ id: 5, score: 30 }, { id: 1, score: 20 }, { id: 3, score: 10 }]);
            // A score back at 0 (a death) leaves the ranking.
            expect(r.tick({ 5: 0 })).toEqual([1, 3]);
            expect(r.lives.rankOf(r.list[4])).toBe(0);
        });

        it('on a tie the earlier order stays; a third at the same score goes after; new ties go by id', () => {
            const r = rig(6);
            expect(r.tick({ 2: 3 })).toEqual([2]);
            // 1 draws level with 2, and 1 has the lower id, but 2 was there first.
            expect(r.tick({ 1: 3 })).toEqual([2, 1]);
            expect(r.tick({ 3: 3 })).toEqual([2, 1, 3]);
            // Ahead, then level again: back to the earlier order, which is now 1 first.
            expect(r.tick({ 1: 4 })).toEqual([1, 2, 3]);
            expect(r.tick({ 1: 3 })).toEqual([1, 2, 3]);
            // 6 and 5 begin to score the same on one tick, below the others: by id, 5 then 6.
            r.tick({ 6: 1, 5: 1 });
            expect(r.lives.rankOf(r.list[4])).toBe(4);
            expect(r.lives.rankOf(r.list[5])).toBe(5);
            // And that tie holds across ticks.
            r.tick();
            expect(r.lives.rankOf(r.list[4])).toBe(4);
            expect(r.lives.rankOf(r.list[5])).toBe(5);
        });

        it('has 0, 1, 2 or 3 rows, and the Top message and rows agree', () => {
            const r = rig(4);
            r.tick();
            expect(r.lives.top).toEqual([]);
            expect(r.lives.topRows).toEqual([]);
            expect(decodeTop(r.lives.topMessage())).toEqual({ entries: [] });
            r.tick({ 4: 7 });
            expect(r.lives.topRows).toEqual([{ id: 4, score: 7 }]);
            expect(decodeTop(r.lives.topMessage())).toEqual({ entries: [{ id: 4, name: 'P4' }] });
            r.tick({ 2: 9 });
            expect(r.lives.topRows).toEqual([{ id: 2, score: 9 }, { id: 4, score: 7 }]);
            expect(decodeTop(r.lives.topMessage())).toEqual({ entries: [{ id: 2, name: 'P2' }, { id: 4, name: 'P4' }] });
            r.tick({ 1: 1, 3: 2 });
            expect(r.lives.topRows).toEqual([{ id: 2, score: 9 }, { id: 4, score: 7 }, { id: 3, score: 2 }]);
            expect(decodeTop(r.lives.topMessage())!.entries.map((e) => e.name)).toEqual(['P2', 'P4', 'P3']);
            // Everyone is told on each of those three changes (ticks 2, 3 and 4), and not before the first score.
            expect(r.tops()).toHaveLength(12);
            expect([...new Set(r.tops().map((t) => t.tick))]).toEqual([2, 3, 4]);
        });

        it('sends Top to everyone when the set of ids changes, not when only the order does', () => {
            const r = rig(5);
            r.tick({ 1: 50, 2: 40, 3: 30 });
            const first = r.tops();
            expect(tos(first)).toEqual([1, 2, 3, 4, 5]); // everyone, bystanders too
            expect(first.every((t) => t.tick === 1 && ids(t).join() === '1,2,3')).toBe(true);
            expect(first[0].entries.map((e) => e.name)).toEqual(['P1', 'P2', 'P3']);
            // The order changes, and scores move: nothing is sent.
            r.tick({ 3: 60 });
            r.tick({ 2: 70, 1: 45 });
            expect(r.lives.top.map((p) => p.id)).toEqual([2, 3, 1]);
            r.tick({ 4: 10, 5: 20 }); // below the three: still nothing
            expect(r.tops()).toHaveLength(5);
            expect(r.lives.stats.topChanges).toBe(1);
            // 4 climbs past the third: the set changes, once, to all five, best first.
            r.tick({ 4: 50 });
            const second = r.tops().slice(5);
            expect(tos(second)).toEqual([1, 2, 3, 4, 5]);
            expect(second.every((t) => t.tick === 5 && ids(t).join() === '2,3,4')).toBe(true);
            expect(r.lives.stats.topChanges).toBe(2);
            // A death out of the three is a change too.
            r.tick({ 2: 0 });
            expect(r.tops().slice(10).every((t) => ids(t).join() === '3,4,1' && t.tick === 6)).toBe(true);
            expect(r.tops()).toHaveLength(15);
            expect(r.lives.stats.topChanges).toBe(3);
        });

        it('when the leader leaves, the others move up and everyone is told', () => {
            const r = rig(5);
            r.tick({ 1: 90, 2: 80, 3: 70, 4: 60, 5: 50 });
            expect(r.tops()).toHaveLength(5);
            // The leader goes (forget, then out of the players), between two ticks.
            r.lives.forget(r.list[0]);
            r.players.delete(1);
            // A Welcome now names only the ships still here.
            expect(ids(decodeTop(r.lives.topMessage())!)).toEqual([2, 3]);
            expect(r.lives.rankOf(r.list[0])).toBe(0);
            expect(r.tick()).toEqual([2, 3, 4]);
            const after = r.tops().slice(5);
            expect(tos(after)).toEqual([2, 3, 4, 5]);
            expect(after.every((t) => t.tick === 2 && ids(t).join() === '2,3,4')).toBe(true);
            expect(r.list.slice(1).map((p) => r.lives.rankOf(p))).toEqual([1, 2, 3, 4]);
            expect(r.lives.stats.topChanges).toBe(2);
            // A leaver outside the three moves nobody into it, and sends nothing.
            r.lives.forget(r.list[4]);
            r.players.delete(5);
            r.tick();
            expect(r.tops()).toHaveLength(9);
        });

        it('a lone leader leaving leaves an empty Top, sent once', () => {
            const r = rig(2);
            r.tick({ 2: 5 });
            r.lives.forget(r.list[1]);
            r.players.delete(2);
            r.tick();
            r.tick();
            expect(r.tops().filter((t) => t.tick > 1).map((t) => [t.to, t.entries])).toEqual([[1, []]]);
        });

        it('rankOf is a ship\'s place among the ranked, also past the third, and 0 without a score', () => {
            const r = rig(7);
            r.tick({ 1: 10, 2: 50, 3: 40, 4: 30, 5: 20, 6: 20 });
            expect(r.list.map((p) => r.lives.rankOf(p))).toEqual([6, 1, 2, 3, 4, 5, 0]);
            // 6 pulls ahead of 5, then a newcomer takes the lead: everyone below shifts down.
            r.tick({ 6: 21 });
            r.tick({ 7: 99 });
            expect(r.list.map((p) => r.lives.rankOf(p))).toEqual([7, 2, 3, 4, 6, 5, 1]);
        });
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
        expect(lives.top).toEqual([]);
        expect(lives.rankOf(a)).toBe(0);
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
