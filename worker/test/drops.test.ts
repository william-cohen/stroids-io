/**
 * The rules of drops (#77) as tests: the real Drops and Combat, and the shared stepPlayer a ship is
 * stepped by on the server and in the client, in a small loop that does what World.step does.
 */
import { describe, expect, it } from 'vitest';
import {
    ASTEROID_SEED, DROP_BLINK_TICKS, DROP_LIFE_TICKS, DROP_MARGIN, DROP_POINTS, DropKind, EffectKind, GAME_SIZE, INPUT_THRUST,
    KILL_DROP_DELAY, LifeEvent, LockKind, MAX_LASERS, MAX_THRUSTERS, MsgType, PICKUP_RADIUS, RESPAWN_TICKS, ShotResult,
    BUBBLE_RECHARGE_TICKS, SPARE_UPGRADE_POINTS, TELEGRAPH_TICKS, Upgrade, applyGains, asteroidAt, copyShip, createShip, decodeDropTaken, decodeDrops, decodeEffect,
    encodeDrops, heldUpgrades, isSpecial, makeField, makeNearIndex, messageType, spawnShip, stepPlayer, rockGone,
    type Drop, type Effect, type InputBits, type Point, type ShipState,
} from '@stroids/shared';
import { Combat, type Bolt } from '../src/Combat';
import { Drops, LIVE_KINDS } from '../src/Drops';

interface P { id: number; ship: ShipState; visible: Set<P>; lastBits: number }

const bareField = makeField(ASTEROID_SEED, 0);
const bareIndex = makeNearIndex(bareField);

/** A live ship, spawned and let out of spawn protection, at (x, y) in an empty sky. */
function ship(id: number, x: number, y: number): P {
    const s = createShip(0, 0);
    spawnShip(s, bareIndex, id, 1);
    s.shielded = false;
    s.x = x;
    s.y = y;
    return { id, ship: s, visible: new Set(), lastBits: 0 };
}

/** Seeded and repeatable. */
function seeded(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** What each player was sent, by player. */
type Inbox = Map<P, ArrayBuffer[]>;

/** A Drops and Combat over `players`, and the loop of World.step: land, step each ship, then drops. */
function world(players: P[], opts: { field?: ReturnType<typeof makeField>; rand?: () => number; kinds?: readonly DropKind[] } = {}) {
    const field = opts.field ?? bareField;
    const index = field === bareField ? bareIndex : makeNearIndex(field);
    const combat = new Combat<P>(index);
    const drops = new Drops<P>(combat, { rand: opts.rand ?? seeded(1), kinds: opts.kinds ?? LIVE_KINDS });
    const inbox: Inbox = new Map(players.map((p) => [p, []]));
    const send = (to: P, msg: ArrayBuffer): void => { inbox.get(to)?.push(msg); };
    combat.onRockBreak = (i, landTick, everyone, out) => { drops.fromRock(field, i, landTick, everyone, out); };
    let t = 100;
    const events: Array<{ tick: number; id: number; event: LifeEvent }> = [];
    const w = {
        combat, drops, inbox, send, field, index,
        get t() { return t; },
        players,
        /** Run `n` ticks; `bits` says what a ship holds. */
        run(n: number, bits: (p: P, t: number) => InputBits = () => 0) {
            for (let i = 0; i < n; i++) {
                t++;
                combat.land(t);
                for (const p of players) {
                    const ev = stepPlayer(p.ship, bits(p, t), t, index, p.id, combat.effectsOf(p));
                    if (ev !== LifeEvent.None) events.push({ tick: t, id: p.id, event: ev });
                }
                drops.step(t, { values: () => players }, send);
            }
        },
        make(kind: DropKind, x: number, y: number, openTick = t) {
            return drops.make(kind, x, y, openTick, { values: () => players }, send);
        },
        /** The messages `p` was sent of a type. */
        got(p: P, type: number) { return inbox.get(p)!.filter((m) => messageType(m) === type); },
        events,
    };
    return w;
}

/** Fly a ship dead straight at (x, y)? Simpler: put it there. */
function onto(p: P, d: Drop, dist = 0): void {
    p.ship.x = Math.fround(d.x + dist);
    p.ship.y = d.y;
}

describe('a drop and the ship that takes it', () => {
    it.each([
        [DropKind.Laser, (s: ShipState) => s.lasers, 2],
        [DropKind.Thrusters, (s: ShipState) => s.thrusters, 1],
        [DropKind.Shield, (s: ShipState) => (s.bubble ? 1 : 0), 1],
        [DropKind.Missile, (s: ShipState) => (s.missile ? 1 : 0), 1],
    ] as const)('kind %i: claimed on a tick, it is told at once and takes effect exactly 15 ticks later', (kind, level, after) => {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        const d = w.make(kind, 3000 + PICKUP_RADIUS, 3000);
        w.run(1);
        const claimed = w.t;
        // Told to everyone at once: the claim, and to the claimer the effect with the tick it lands on.
        expect(decodeDropTaken(w.got(a, MsgType.DropTaken)[0])).toEqual({ id: d.id, ship: 1, tick: claimed });
        const e = decodeEffect(w.got(a, MsgType.Effect)[0])!;
        expect(e.tick).toBe(claimed + TELEGRAPH_TICKS);
        expect(e.kind).toBe(EffectKind.Upgrade);
        const before = level(a.ship);
        w.run(TELEGRAPH_TICKS - 1);
        expect(level(a.ship), 'not before its tick').toBe(before);
        w.run(1);
        expect(level(a.ship)).toBe(after);
        expect(w.drops.list).toHaveLength(0);
    });

    it('a Points drop is +100 on the same tick rule', () => {
        const a = ship(1, 3000, 3000);
        // Spawn-protected, so the score only moves by what lands.
        a.ship.shielded = true;
        const w = world([a]);
        w.make(DropKind.Points, 3000, 3000);
        w.run(1);
        const base = a.ship.score;
        expect(decodeEffect(w.got(a, MsgType.Effect)[0])).toMatchObject({ kind: EffectKind.Points, value: DROP_POINTS });
        w.run(TELEGRAPH_TICKS - 1);
        expect(a.ship.score).toBe(base);
        w.run(1);
        expect(a.ship.score).toBe(base + DROP_POINTS);
    });

    it('is worth points once the ship is at the limit: lasers, thrusters, a bubble, a launcher', () => {
        const a = ship(1, 3000, 3000);
        a.ship.lasers = MAX_LASERS;
        a.ship.thrusters = MAX_THRUSTERS;
        a.ship.bubble = true;
        a.ship.missile = true;
        const w = world([a]);
        const before = a.ship.score;
        const gear = copyShip(a.ship, createShip(0, 0));
        for (const kind of [DropKind.Laser, DropKind.Thrusters, DropKind.Shield, DropKind.Missile]) w.make(kind, 3000, 3000);
        w.run(1);
        w.run(TELEGRAPH_TICKS);
        expect(a.ship).toMatchObject({ lasers: gear.lasers, thrusters: gear.thrusters, bubble: true, missile: true });
        // Four spares, and the ticks of the climb between.
        const climbed = a.ship.score - before;
        expect(climbed).toBeGreaterThanOrEqual(4 * SPARE_UPGRADE_POINTS);
        expect(climbed - 4 * SPARE_UPGRADE_POINTS).toBeLessThan(TELEGRAPH_TICKS + 1);
    });

    it('gives a third laser then spares: two laser drops in the air at once land one after the other', () => {
        const a = ship(1, 3000, 3000);
        a.ship.lasers = 2;
        const w = world([a]);
        w.make(DropKind.Laser, 3000, 3000);
        w.make(DropKind.Laser, 3010, 3000);
        w.run(1 + TELEGRAPH_TICKS);
        expect(a.ship.lasers).toBe(MAX_LASERS);
        expect(a.ship.score).toBeGreaterThanOrEqual(SPARE_UPGRADE_POINTS);
    });

    it('is out of reach beyond 60 units, and in reach at exactly 60', () => {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        const d = w.make(DropKind.Laser, 3000 + PICKUP_RADIUS + 0.5, 3000);
        w.run(3);
        expect(w.drops.list).toContain(d);
        a.ship.x = Math.fround(3000 + 0.5);
        w.run(1);
        expect(w.drops.list).toHaveLength(0);
    });

    it('cannot be taken before it opens, and is taken the tick it does', () => {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        const open = w.t + 10;
        w.make(DropKind.Laser, 3000, 3000, open);
        w.run(9);
        expect(w.drops.list).toHaveLength(1);
        expect(w.got(a, MsgType.DropTaken)).toHaveLength(0);
        w.run(1);
        expect(w.t).toBe(open);
        expect(decodeDropTaken(w.got(a, MsgType.DropTaken)[0])!.tick).toBe(open);
    });

    it('is not taken by a dead ship, nor by a ship that just died on that tick', () => {
        const a = ship(1, 3000, 3000);
        a.ship.alive = false;
        a.ship.respawnTick = 10_000;
        const w = world([a]);
        w.make(DropKind.Laser, 3000, 3000);
        w.run(5);
        expect(w.drops.list).toHaveLength(1);
    });

    it('is taken by a spawn-protected ship too: protection is from rocks and hits, not from loot', () => {
        const a = ship(1, 3000, 3000);
        a.ship.shielded = true;
        const w = world([a]);
        w.make(DropKind.Laser, 3000, 3000);
        w.run(1);
        expect(w.drops.list).toHaveLength(0);
    });
});

describe('two ships reaching one drop', () => {
    it('the one that gets there first has it, and the other is told it is gone', () => {
        const a = ship(1, 3000 - 400, 3000);
        const b = ship(2, 3000 + 300, 3000);
        const w = world([a, b]);
        w.make(DropKind.Laser, 3000, 3000);
        // Both fly at it; b is nearer, so it arrives first.
        a.ship.angle = 0;
        b.ship.angle = 2048;
        w.run(120, () => INPUT_THRUST);
        const taken = decodeDropTaken(w.got(a, MsgType.DropTaken)[0])!;
        expect(taken.ship).toBe(2);
        expect(w.got(a, MsgType.DropTaken)).toHaveLength(1);
        expect(w.got(a, MsgType.Effect)).toHaveLength(0);
        expect(w.got(b, MsgType.Effect)).toHaveLength(1);
        expect(b.ship.lasers).toBe(2);
        expect(a.ship.lasers).toBe(1);
    });

    it('on one tick, the nearer wins; as near, the lower id', () => {
        for (const [da, db, winner] of [[40, 10, 2], [10, 40, 1], [30, -30, 1], [-30, 30, 1]] as const) {
            const a = ship(1, 0, 0);
            const b = ship(2, 0, 0);
            const w = world([a, b]);
            const d = w.make(DropKind.Laser, 3000, 3000);
            // da and db are the offsets along x; -30 and 30 are equally near.
            onto(a, d, da);
            onto(b, d, db);
            w.run(1);
            expect(decodeDropTaken(w.got(a, MsgType.DropTaken)[0])!.ship, `${da} ${db}`).toBe(winner);
            expect(w.got(a, MsgType.Effect).length + w.got(b, MsgType.Effect).length).toBe(1);
        }
    });

    it('never gives one drop to two ships, over many tied claims', () => {
        for (let seed = 1; seed <= 200; seed++) {
            const r = seeded(seed);
            const players = [ship(1, 0, 0), ship(2, 0, 0), ship(3, 0, 0)];
            const w = world(players);
            const d = w.make(DropKind.Thrusters, 2000 + r() * 4000, 2000 + r() * 4000);
            for (const p of players) {
                p.ship.x = Math.fround(d.x + (r() - 0.5) * 100);
                p.ship.y = Math.fround(d.y + (r() - 0.5) * 100);
            }
            w.run(1);
            const effects = players.reduce((n, p) => n + w.got(p, MsgType.Effect).length, 0);
            const near = players.filter((p) => Math.hypot(p.ship.x - d.x, p.ship.y - d.y) <= PICKUP_RADIUS).length;
            expect(effects, `seed ${seed}`).toBe(near ? 1 : 0);
        }
    });
});

describe('expiry', () => {
    it('lasts 20 s from opening: taken on its last tick, gone on the next, blinking for the last 5 s', () => {
        expect(DROP_LIFE_TICKS).toBe(600);
        expect(DROP_BLINK_TICKS).toBe(150);
        const a = ship(1, 100, 100);
        const w = world([a]);
        const open = w.t + 1;
        const d = w.make(DropKind.Points, 5000, 5000, open);
        expect(d.expiryTick).toBe(open + DROP_LIFE_TICKS);
        w.run(DROP_LIFE_TICKS - 1);
        expect(w.t).toBe(d.expiryTick - 2);
        expect(w.drops.list).toHaveLength(1);
        // On its last tick a ship that arrives has it...
        onto(a, d, 10);
        w.run(1);
        expect(w.drops.list).toHaveLength(0);
        expect(w.drops.stats.taken).toBe(1);
        // ...and one that arrives a tick later finds nothing.
        const b = ship(1, 100, 100);
        const w2 = world([b]);
        const d2 = w2.make(DropKind.Points, 5000, 5000, w2.t + 1);
        w2.run(DROP_LIFE_TICKS + 1);
        expect(w2.t).toBe(d2.expiryTick);
        expect(w2.drops.list).toHaveLength(0);
        expect(w2.drops.stats).toMatchObject({ taken: 0, expired: 1 });
        onto(b, d2, 0);
        w2.run(1);
        expect(w2.got(b, MsgType.DropTaken)).toHaveLength(0);
    });

    it('a drop that expires is not in the list a newcomer gets; one not yet open is', () => {
        const a = ship(1, 100, 100);
        const w = world([a]);
        const old = w.make(DropKind.Points, 5000, 5000, w.t + 1);
        w.run(DROP_LIFE_TICKS + 5);
        const soon = w.make(DropKind.Laser, 6000, 5000, w.t + 15);
        const list = decodeDrops(w.drops.listMessage()!)!;
        expect(list.map((d) => d.id)).toEqual([soon.id]);
        expect(list[0]).toEqual({ ...soon });
        expect(w.drops.list).not.toContain(old);
    });

    it('lists nothing when there are no drops', () => {
        expect(world([ship(1, 0, 0)]).drops.listMessage()).toBeUndefined();
    });
});

describe('a drop from a kill', () => {
    it('leaves one piece the ship had: lasers past the first, thruster levels, a bubble, a launcher', () => {
        const a = ship(1, 3000, 3000);
        a.ship.lasers = 3;
        a.ship.thrusters = 2;
        a.ship.bubble = true;
        const w = world([a], { kinds: [DropKind.Laser, DropKind.Thrusters, DropKind.Points, DropKind.Shield, DropKind.Missile] });
        const held = heldUpgrades(a.ship);
        const seen = new Set<number>();
        for (let i = 0; i < 60; i++) {
            const d = w.drops.fromKill(3000, 3000, held, 100, { values: () => [a] }, w.send)!;
            seen.add(d.kind);
            expect(d.openTick).toBe(100 + KILL_DROP_DELAY);
        }
        // Only what it had: never a Missile or Points, and each of the three it had does come up.
        expect([...seen].sort()).toEqual([DropKind.Laser, DropKind.Thrusters, DropKind.Shield]);
    });

    it('leaves nothing from a bare ship', () => {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        expect(w.drops.fromKill(3000, 3000, heldUpgrades(a.ship), 100, { values: () => [a] }, w.send)).toBeUndefined();
        expect(w.drops.list).toHaveLength(0);
        expect(w.inbox.get(a)).toHaveLength(0);
    });

    it('appears where the ship died, inside the walls, and is announced to everyone at once', () => {
        const a = ship(1, 0, 0);
        const b = ship(2, 0, 0);
        const w = world([a, b]);
        const d = w.drops.fromKill(-30, GAME_SIZE + 90, [Upgrade.Laser], 100, { values: () => [a, b] }, w.send)!;
        expect(d).toMatchObject({ x: DROP_MARGIN, y: GAME_SIZE - DROP_MARGIN, kind: DropKind.Laser });
        for (const p of [a, b]) expect(decodeDrops(w.got(p, MsgType.Drops)[0])).toEqual([d]);
    });

    it('a ship killed by a bolt a tick after it claimed an upgrade loses what it claimed with the rest, and respawns bare', () => {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        w.make(DropKind.Thrusters, 3000, 3000);
        w.run(1);
        const claimed = w.t;
        // A bolt that lands 5 ticks after the claim, before the upgrade does.
        w.combat.shoot(ship(9, 0, 0), {
            aim: { kind: LockKind.Ship, id: 1, since: 0 }, target: a, result: ShotResult.Ship, struck: 1,
        } satisfies Bolt<P>, claimed + 5 - TELEGRAPH_TICKS, { values: () => [a] }, w.send);
        w.run(TELEGRAPH_TICKS - 5 + 5);
        expect(w.events.map((e) => e.event)).toContain(LifeEvent.Killed);
        // The upgrade landed on a dead ship: ignored.
        expect(a.ship.alive).toBe(false);
        expect(a.ship.thrusters).toBe(0);
        w.run(RESPAWN_TICKS + 5);
        expect(a.ship).toMatchObject({ alive: true, thrusters: 0, lasers: 1 });
    });
});

describe('a drop from a rock', () => {
    // The field every client builds: a special rock (index 0 is) and an ordinary one (index 1).
    const field = makeField(ASTEROID_SEED);

    function bolt(rock: number): Bolt<P> {
        return { aim: { kind: LockKind.Rock, id: rock, since: 0 }, target: undefined, result: ShotResult.Rock, struck: rock };
    }

    it('leaves one where the special rock is when it breaks, announced when the bolt is decided', () => {
        const a = ship(1, 100, 100);
        const w = world([a], { field });
        expect(isSpecial(0) && !isSpecial(1)).toBe(true);
        const fire = w.t;
        w.combat.shoot(a, bolt(0), fire, { values: () => [a] }, w.send);
        // At once, not 15 ticks later; opening when the rock breaks.
        const [d] = decodeDrops(w.got(a, MsgType.Drops)[0])!;
        const at: Point = { x: 0, y: 0 };
        asteroidAt(field, 0, fire + TELEGRAPH_TICKS, at);
        expect(d.openTick).toBe(fire + TELEGRAPH_TICKS);
        expect(d.expiryTick).toBe(d.openTick + DROP_LIFE_TICKS);
        expect(d.x).toBeCloseTo(Math.min(GAME_SIZE - DROP_MARGIN, Math.max(DROP_MARGIN, at.x)), 2);
        expect(d.y).toBeCloseTo(Math.min(GAME_SIZE - DROP_MARGIN, Math.max(DROP_MARGIN, at.y)), 2);
        expect(LIVE_KINDS).toContain(d.kind);
        expect(rockGone(field, 0, fire + TELEGRAPH_TICKS)).toBe(true);
    });

    it('leaves nothing for an ordinary rock, or for a rock another bolt already broke', () => {
        const a = ship(1, 100, 100);
        // A field of its own: the one above has had rock 0 broken by the tests before this one.
        const w = world([a], { field: makeField(ASTEROID_SEED) });
        w.combat.shoot(a, bolt(1), w.t, { values: () => [a] }, w.send);
        expect(w.drops.list).toHaveLength(0);
        // Rock 0 twice: the second bolt flies wide, and leaves no second drop.
        w.combat.shoot(a, bolt(0), w.t, { values: () => [a] }, w.send);
        w.combat.shoot(a, bolt(0), w.t + 1, { values: () => [a] }, w.send);
        expect(w.drops.list).toHaveLength(1);
        expect(w.drops.stats.fromRocks).toBe(1);
    });

    it('rolls every kind, missiles too (#79), with their odds', () => {
        expect(LIVE_KINDS).toEqual([DropKind.Laser, DropKind.Thrusters, DropKind.Points, DropKind.Shield, DropKind.Missile]);
        const a = ship(1, 100, 100);
        const w = world([a], { field, rand: seeded(5) });
        const kinds = new Map<number, number>();
        for (let i = 0; i < 6000; i++) {
            const d = w.drops.fromRock(field, 0, 100, { values: () => [] }, w.send)!;
            kinds.set(d.kind, (kinds.get(d.kind) ?? 0) + 1);
            (w.drops.list as Drop[]).length = 0;
        }
        expect((kinds.get(DropKind.Missile) ?? 0) / 6000).toBeCloseTo(15 / 100, 1);
        expect((kinds.get(DropKind.Laser) ?? 0) / 6000).toBeCloseTo(25 / 100, 1);
        expect((kinds.get(DropKind.Shield) ?? 0) / 6000).toBeCloseTo(20 / 100, 1);
    });

    it('is the same drops for the same seed: a test can seed the roll', () => {
        const roll = (seed: number) => {
            const a = ship(1, 100, 100);
            const w = world([a], { field, rand: seeded(seed) });
            return Array.from({ length: 20 }, () => w.drops.fromRock(field, 0, 100, { values: () => [] }, w.send)!.kind);
        };
        expect(roll(3)).toEqual(roll(3));
        expect(roll(3)).not.toEqual(roll(4));
    });
});

describe('ids and the list after Welcome', () => {
    it('are unique among live drops, and wrap past 65535 without reusing one still lying about', () => {
        const a = ship(1, 100, 100);
        const w = world([a]);
        (w.drops as unknown as { nextId: number }).nextId = 0xffff;
        const first = w.make(DropKind.Points, 5000, 5000);
        const second = w.make(DropKind.Points, 5100, 5000);
        expect([first.id, second.id]).toEqual([0xffff, 1]);
        (w.drops as unknown as { nextId: number }).nextId = 1;
        const third = w.make(DropKind.Points, 5200, 5000);
        expect(third.id).toBe(2);
    });

    it('the list after Welcome is the live drops, and what encodeDrops says of them', () => {
        const a = ship(1, 100, 100);
        const w = world([a]);
        w.make(DropKind.Laser, 5000, 5000);
        w.make(DropKind.Points, 5100, 5000, w.t + 40);
        expect(decodeDrops(w.drops.listMessage()!)).toEqual(decodeDrops(encodeDrops(w.drops.list))!);
        expect(w.drops.list).toHaveLength(2);
    });
});

/** `applyGains` is what stepPlayer runs, so the landing of a claim is the same rule as the dev loadout's. */
describe('the effect a claim sends is the one stepPlayer applies', () => {
    it('matches applyGains for every kind', () => {
        for (const kind of [DropKind.Laser, DropKind.Thrusters, DropKind.Shield, DropKind.Missile, DropKind.Points]) {
            const a = ship(1, 3000, 3000);
            const w = world([a]);
            w.make(kind, 3000, 3000);
            w.run(1);
            const e = decodeEffect(w.got(a, MsgType.Effect)[0])!;
            const expected = copyShip(a.ship, createShip(0, 0));
            applyGains(expected, [{ kind: e.kind, value: e.value } satisfies Effect]);
            w.run(TELEGRAPH_TICKS);
            expect({ ...a.ship, score: 0 }).toMatchObject({
                lasers: expected.lasers, thrusters: expected.thrusters, bubble: expected.bubble, missile: expected.missile,
            });
        }
    });
});

describe('a picked-up shield (#78)', () => {
    /** A bolt from ship 9 that lands on `a` on tick `landTick`. */
    function bolt(w: ReturnType<typeof world>, a: P, landTick: number): void {
        w.combat.shoot(ship(9, 0, 0), {
            aim: { kind: LockKind.Ship, id: a.id, since: 0 }, target: a, result: ShotResult.Ship, struck: a.id,
        } satisfies Bolt<P>, landTick - TELEGRAPH_TICKS, { values: () => [a] }, w.send);
    }
    /** Ship `a` takes a Shield drop; returns once it has landed. */
    function shielded() {
        const a = ship(1, 3000, 3000);
        const w = world([a]);
        w.make(DropKind.Shield, 3000, 3000);
        w.run(1 + TELEGRAPH_TICKS);
        expect(a.ship.bubble).toBe(true);
        return { a, w };
    }

    it('takes the bolt that would have killed, and is down for 5 s from it', () => {
        const { a, w } = shielded();
        bolt(w, a, w.t + 10);
        w.run(10);
        expect(a.ship.alive).toBe(true);
        expect(w.events.map((e) => e.event)).not.toContain(LifeEvent.Killed);
        expect(a.ship.bubble).toBe(true);
        expect(a.ship.bubbleReadyTick).toBe(w.t + BUBBLE_RECHARGE_TICKS);
        expect(BUBBLE_RECHARGE_TICKS).toBe(150);
    });

    it('does not block a bolt that lands the tick before it is back, and blocks one that lands on the tick it returns', () => {
        const down = shielded();
        const landed = down.w.t + 10;
        bolt(down.w, down.a, landed);
        bolt(down.w, down.a, landed + BUBBLE_RECHARGE_TICKS - 1);
        down.w.run(10 + BUBBLE_RECHARGE_TICKS);
        expect(down.w.events.map((e) => e.event)).toContain(LifeEvent.Killed);

        const back = shielded();
        const first = back.w.t + 10;
        bolt(back.w, back.a, first);
        bolt(back.w, back.a, first + BUBBLE_RECHARGE_TICKS);
        back.w.run(10 + BUBBLE_RECHARGE_TICKS);
        expect(back.a.ship.alive).toBe(true);
        expect(back.w.events.map((e) => e.event)).not.toContain(LifeEvent.Killed);
    });

    it('is lost with the life: a ship that dies respawns with no bubble', () => {
        const { a, w } = shielded();
        bolt(w, a, w.t + 5);
        bolt(w, a, w.t + 6); // while the bubble is down
        w.run(6);
        expect(a.ship.alive).toBe(false);
        w.run(RESPAWN_TICKS + 5);
        expect(a.ship).toMatchObject({ alive: true, bubble: false });
    });

    it('a ship that already has one gets the spare points instead', () => {
        const { a, w } = shielded();
        const before = a.ship.score;
        w.make(DropKind.Shield, 3000, 3000);
        w.run(1 + TELEGRAPH_TICKS);
        expect(a.ship.bubble).toBe(true);
        expect(a.ship.score - before).toBeGreaterThanOrEqual(SPARE_UPGRADE_POINTS);
    });
});
