/**
 * The awkward cases of a bubble stopping a small rock (#112), each forced on the real World with real client
 * Sessions on a quiet network: a ship is parked where a glowing (small) rock will arrive, and the test makes
 * the rest happen on the ticks it wants. What the rule does on a tick is shared/src/sim/rammed.test.ts; this
 * is what the server does with it: the break, the drop that isn't, who is paid, and what the clients hear.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    BUBBLE_RECHARGE_TICKS, DeathCause, INPUT_FIRE_LASER, LOCK_GRACE_TICKS, LOCK_TICKS, EffectKind, GAME_SIZE, KILL_POINTS, LockKind, RESPAWN_TICKS, SHIP_RADIUS, ShotResult, TELEGRAPH_TICKS, Upgrade,
    MissileEnd, asteroidAt, asteroidsNear, isSpecial, makeNearIndex, type AsteroidField, type Died, type NearIndex, type Point, type ShipState,
} from '@stroids/shared';
import type { Combat } from '../src/Combat';
import type { Missiles } from '../src/Missiles';
import { startSim, type SimClient } from './netsim';
import { HudFeed } from '../../client/src/game/HudFeed';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside {
    players: Map<WebSocket, WP>;
    combat: Combat<WP>;
    missiles: Missiles<WP>;
    lives: { index: NearIndex };
    tick: number;
    trySendTo: (p: WP, msg: ArrayBuffer) => void;
    devLoadout: Map<WebSocket, Upgrade[]>;
}

const p: Point = { x: 0, y: 0 };

/** What each client has heard announced: drops (Drops lists), whatever has since been taken. */
const heardOf = new WeakMap<SimClient, { drops: number }>();
function listen(c: SimClient): void {
    const h = { drops: 0 };
    heardOf.set(c, h);
    const onDrops = c.session.onDrops.bind(c.session);
    c.session.onDrops = (list) => { h.drops += list.length; onDrops(list); };
}
const heard = (c: SimClient) => heardOf.get(c)!;

/** The rocks a still ship at (x, y) touches on `tick`. */
function touching(index: NearIndex, tick: number, x: number, y: number): number[] {
    const out: number[] = [];
    asteroidsNear(index, tick, x, y, SHIP_RADIUS, (i) => out.push(i));
    return out;
}

/**
 * A glowing rock (all are small) well inside the walls, and a point on its path where a still ship first
 * touches it on `touch`, `ahead` ticks or more from `now`, and touches no other rock from now till 40 ticks
 * after (so whatever else happens is the test's doing).
 */
function glowingTouch(field: AsteroidField, now: number, ahead = 30, ok: (g: { rock: number; x: number; y: number; touch: number }) => boolean = () => true) {
    const index = makeNearIndex(field);
    for (let i = 0; i < field.count; i++) {
        if (!isSpecial(i)) continue;
        asteroidAt(field, i, now + ahead + 6, p);
        if (p.x < 1500 || p.x > GAME_SIZE - 1500 || p.y < 1500 || p.y > GAME_SIZE - 1500) continue;
        const x = Math.fround(p.x);
        const y = Math.fround(p.y);
        let touch = -1;
        let alone = true;
        for (let t = now + 1; t <= now + ahead + 46 && alone; t++) {
            const on = touching(index, t, x, y);
            if (on.some((j) => j !== i)) alone = false;
            if (touch < 0 && on.includes(i)) touch = t;
        }
        if (alone && touch >= now + ahead && ok({ rock: i, x, y, touch })) return { rock: i, x, y, touch };
    }
    throw new Error('no glowing rock to park on');
}

async function setup(opts: { bubbles?: [boolean, boolean] } = {}) {
    const [bubbleA = true, bubbleB = false] = opts.bubbles ?? [];
    const sim = await startSim();
    const w = sim.world as unknown as Inside;
    const a = sim.join({ lagMs: 0, jitterMs: 0, seed: 1 }, 'a');
    const b = sim.join({ lagMs: 0, jitterMs: 0, seed: 2 }, 'b');
    listen(a);
    listen(b);
    if (bubbleA) w.devLoadout.set(a.ws, [Upgrade.Bubble]);
    if (bubbleB) w.devLoadout.set(b.ws, [Upgrade.Bubble]);
    await sim.run(1000);
    const of = (c: SimClient) => w.players.get(c.ws)!;
    const field = w.lives.index.field;
    /** Put `c`'s ship at (x, y), still, out of spawn protection: as if it had flown there and stopped. */
    const park = (c: SimClient, x: number, y: number) => {
        const s = of(c).ship;
        Object.assign(s, { x, y, vx: 0, vy: 0, shielded: false, shieldLinger: 0, grace: false });
        c.bits = 0;
    };
    return { sim, w, a, b, of, field, park, now: () => w.tick };
}

/** The ram's tick from a ship's bubble (it popped then) and its rock. */
function ramOf(s: ShipState): { tick: number; rock: number } {
    return { tick: s.bubbleReadyTick - BUBBLE_RECHARGE_TICKS, rock: s.rammed };
}

describe('a bubble stops a small rock: the server side, each case forced', () => {
    it('a glowing rock rammed leaves no drop for anyone, pays nobody, and breaks 15 ticks on for everyone', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const g = glowingTouch(field, now());
        park(a, g.x, g.y);
        // B well away, out of the way of everything.
        park(b, g.x + 2500, g.y);
        const scoreB = of(b).ship.score;
        await sim.run(2000);
        const A = of(a).ship;
        expect(A.alive).toBe(true);
        expect(ramOf(A)).toEqual({ tick: g.touch, rock: g.rock });
        expect(w.combat.stats.rammed).toBe(1);
        expect(field.brokenFrom[g.rock]).toBe(g.touch + TELEGRAPH_TICKS);
        // Both clients heard the break, and neither heard of a drop.
        for (const c of [a, b]) {
            expect(c.session.field!.brokenFrom[g.rock]).toBe(g.touch + TELEGRAPH_TICKS);
            expect(heard(c).drops).toBe(0);
        }
        // Nobody was paid: B scored only for time alive, A too (10 a second, not 100 or 250 more).
        expect(of(b).ship.score - scoreB).toBeLessThan(25);
        expect(A.score).toBeLessThan(40);
        // A's own prediction agrees: no correction since it was parked.
        expect(a.session.predictor.state.rammed).toBe(g.rock);
    });

    it('the same glowing rock shot normally still leaves a drop', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const g = glowingTouch(field, now());
        park(a, g.x + 2500, g.y);
        park(b, g.x - 2500, g.y);
        w.combat.shoot(of(b), { aim: { kind: LockKind.Rock, id: g.rock, since: 0 }, target: undefined, result: ShotResult.Rock, struck: g.rock }, now(), w.players, w.trySendTo);
        await sim.run(2000);
        expect(heard(a).drops).toBe(1);
        expect(heard(b).drops).toBe(1);
        expect(w.combat.stats.rammed).toBe(0);
    });

    it('a bolt landing on the tick of the ram kills: the bubble is spent on the rock, the shooter is paid, the rock stays', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const g = glowingTouch(field, now(), 30);
        park(a, g.x, g.y);
        park(b, g.x + 400, g.y);
        w.combat.shoot(of(b), { aim: { kind: LockKind.Ship, id: of(a).id, since: 0 }, target: of(a), result: ShotResult.Ship, struck: of(a).id }, g.touch - TELEGRAPH_TICKS, w.players, w.trySendTo);
        const died: Died[] = [];
        const onDied = a.session.onDied.bind(a.session);
        a.session.onDied = (d) => { died.push(d); onDied(d); };
        await sim.run(2000);
        expect(died).toEqual([expect.objectContaining({ tick: g.touch, killer: of(b).id, cause: DeathCause.Bolt })]);
        expect(a.session.predictor.predictedDeaths).toContain(g.touch);
        expect(w.combat.stats.kills).toBe(1);
        expect(b.session.predictor.effectsAt(g.touch + TELEGRAPH_TICKS)).toEqual([{ kind: EffectKind.Points, value: KILL_POINTS }]);
        // Killed on the tick: nothing was stopped, so nothing breaks.
        expect(w.combat.stats.rammed).toBe(0);
        expect(field.brokenFrom[g.rock]).toBe(Infinity);
    });

    it('a rock already due to break by a bolt keeps that break and its one drop; the bubble still pops', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const g = glowingTouch(field, now(), 30);
        park(a, g.x, g.y);
        park(b, g.x + 2500, g.y);
        // A bolt fired now at the rock lands 5 ticks after the touch.
        const fire = g.touch + 5 - TELEGRAPH_TICKS;
        await sim.run(((fire - now()) * 1000) / 30);
        expect(now()).toBeLessThanOrEqual(fire);
        w.combat.shoot(of(b), { aim: { kind: LockKind.Rock, id: g.rock, since: 0 }, target: undefined, result: ShotResult.Rock, struck: g.rock }, fire, w.players, w.trySendTo);
        await sim.run(2000);
        const A = of(a).ship;
        expect(A.alive).toBe(true);
        expect(ramOf(A)).toEqual({ tick: g.touch, rock: g.rock });
        expect(field.brokenFrom[g.rock]).toBe(g.touch + 5);
        expect(w.combat.stats.rammed).toBe(0);
        expect(heard(a).drops).toBe(1);
        expect(heard(b).drops).toBe(1);
    });

    it('two ships ram the same rock a few ticks apart: both bubbles pop, both live, one break', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup({ bubbles: [true, true] });
        const g = glowingTouch(field, now(), 30);
        park(a, g.x, g.y);
        // B a few ticks further along the rock's path.
        asteroidAt(field, g.rock, g.touch + 10, p);
        const bx = Math.fround(p.x);
        const by = Math.fround(p.y);
        park(b, bx, by);
        // The park itself is a correction (a teleport): count from after it, well before the touch.
        await sim.run(300);
        const mis = [a, b].map((c) => c.session.predictor.lifeMispredictions + c.session.predictor.corrections);
        await sim.run(1700);
        const A = of(a).ship;
        const B = of(b).ship;
        expect(A.alive && B.alive).toBe(true);
        expect(ramOf(A)).toEqual({ tick: g.touch, rock: g.rock });
        expect(ramOf(B).rock).toBe(g.rock);
        expect(ramOf(B).tick).toBeGreaterThan(g.touch);
        expect(ramOf(B).tick).toBeLessThan(g.touch + TELEGRAPH_TICKS);
        expect(field.brokenFrom[g.rock]).toBe(g.touch + TELEGRAPH_TICKS);
        expect(w.combat.stats.rammed).toBe(1);
        [a, b].forEach((c, i) => {
            expect(c.session.predictor.lifeMispredictions + c.session.predictor.corrections).toBe(mis[i]);
            expect(heard(c).drops).toBe(0);
        });
    });

    it('the same, but the second ship has no bubble: it dies on the rock, which is whole for it till the break', async () => {
        const { sim, of, field, a, b, park, now } = await setup({ bubbles: [true, false] });
        const g = glowingTouch(field, now(), 30);
        park(a, g.x, g.y);
        asteroidAt(field, g.rock, g.touch + 10, p);
        park(b, Math.fround(p.x), Math.fround(p.y));
        await sim.run(2000);
        expect(of(a).ship.alive).toBe(true);
        const B = of(b).ship;
        expect(B.alive).toBe(false);
        const died = B.respawnTick - RESPAWN_TICKS;
        expect(died).toBeGreaterThan(g.touch);
        expect(died).toBeLessThan(g.touch + TELEGRAPH_TICKS);
        // Predicted on its tick, as any rock death.
        expect(b.session.predictor.predictedDeaths).toContain(died);
        expect(b.session.serverDeaths).toContain(died);
    });

    it('a missile into the rammed rock before its break ends on it, and breaks nothing more', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const index = makeNearIndex(field);
        /** Where B goes: 240 from the touch, on the side the rock comes from. */
        const behind = (g: { rock: number; x: number; y: number; touch: number }) => {
            asteroidAt(field, g.rock, g.touch - 40, p);
            const len = Math.hypot(p.x - g.x, p.y - g.y);
            return { x: Math.fround(g.x + ((p.x - g.x) / len) * 240), y: Math.fround(g.y + ((p.y - g.y) / len) * 240), ux: (p.x - g.x) / len, uy: (p.y - g.y) / len };
        };
        // No other rock near the line from B to A while the missile flies.
        const clearLine = (g: { rock: number; x: number; y: number; touch: number }) => {
            const at = behind(g);
            for (let t = g.touch - 10; t <= g.touch + 15; t++) {
                for (let d = 0; d <= 240; d += 10) {
                    let other = false;
                    asteroidsNear(index, t, g.x + at.ux * d, g.y + at.uy * d, 40, (j) => { if (j !== g.rock) other = true; });
                    if (other) return false;
                }
            }
            return true;
        };
        const g = glowingTouch(field, now(), 30, clearLine);
        park(a, g.x, g.y);
        park(b, g.x + 2500, g.y);
        // Ten ticks before the touch, B goes 240 behind A on the side the rock comes from, facing A, and fires:
        // the rock is between them, and the missile (14 a tick) catches it a few ticks after the touch.
        await sim.run(((g.touch - 10 - now()) * 1000) / 30);
        expect(now()).toBe(g.touch - 10);
        const at = behind(g);
        park(b, at.x, at.y);
        of(b).ship.angle = Math.round((Math.atan2(-at.uy, -at.ux) / (2 * Math.PI)) * 4096) & 4095;
        const ended: Array<{ why: number; struck: number; tick: number }> = [];
        const onGone = a.session.onMissileGone.bind(a.session);
        a.session.onMissileGone = (m) => { ended.push(m); onGone(m); };
        w.missiles.launch(of(b), of(a), now());
        await sim.run(2000);
        expect(ramOf(of(a).ship)).toEqual({ tick: g.touch, rock: g.rock });
        expect(ended.length).toBe(1);
        // It met the rock (MissileEnd.Rock), not A, after the touch and before the break.
        expect(ended[0]).toMatchObject({ why: MissileEnd.Rock, struck: g.rock });
        expect(ended[0].tick).toBeGreaterThanOrEqual(g.touch);
        expect(ended[0].tick).toBeLessThan(g.touch + TELEGRAPH_TICKS);
        expect(of(a).ship.alive).toBe(true);
        expect(field.brokenFrom[g.rock]).toBe(g.touch + TELEGRAPH_TICKS);
        expect(w.combat.stats.rammed).toBe(1);
        expect(heard(a).drops + heard(b).drops).toBe(0);
    });

    it('the rammer killed 3 ticks after the ram: the break still comes, and its new ship has no rammed rock', async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        const g = glowingTouch(field, now(), 30);
        park(a, g.x, g.y);
        park(b, g.x + 400, g.y);
        w.combat.shoot(of(b), { aim: { kind: LockKind.Ship, id: of(a).id, since: 0 }, target: of(a), result: ShotResult.Ship, struck: of(a).id }, g.touch + 3 - TELEGRAPH_TICKS, w.players, w.trySendTo);
        await sim.run(1500);
        expect(of(a).ship.alive).toBe(false);
        expect(field.brokenFrom[g.rock]).toBe(g.touch + TELEGRAPH_TICKS);
        await sim.run(3500);
        const A = of(a).ship;
        expect(A.alive).toBe(true);
        expect(A.rammed).toBe(-1);
        expect(a.session.predictor.state.rammed).toBe(-1);
        expect(heard(a).drops).toBe(1); // the kill's drop (a shield), not the rock's
    });
});

describe('a lock on the rock our bubble stopped (#111 with #112)', () => {
    it("can't be spent or restarted on it, never shows READY, and moves on once the rock breaks", async () => {
        const { sim, w, a, b, of, field, park, now } = await setup();
        // A glowing rock that comes at A, parked on its path, from within 500 for 75 ticks before the touch.
        const near = (g: { rock: number; x: number; y: number; touch: number }) => {
            asteroidAt(field, g.rock, g.touch - 75, p);
            return Math.hypot(p.x - g.x, p.y - g.y) < 500;
        };
        const g = glowingTouch(field, now(), 100, near);
        park(a, g.x, g.y);
        park(b, g.x + 2500, g.y);
        asteroidAt(field, g.rock, g.touch - 75, p);
        of(a).ship.angle = Math.round((Math.atan2(p.y - g.y, p.x - g.x) / (2 * Math.PI)) * 4096) & 4095;
        // A's own HUD, as Game.ts runs it every frame.
        const feed = new HudFeed(1280, 720, false, 'a');
        const frames: Array<{ tick: number; ready: boolean; rock: boolean }> = [];
        const session = a.session as unknown as { frame: (...x: unknown[]) => boolean };
        const frame = session.frame.bind(session);
        session.frame = (...x: unknown[]) => {
            const ok = frame(...x);
            const s = a.session;
            if (!ok || !s.latest || !s.field) return ok;
            const tick = s.clock.currentTick();
            feed.update(s, a.pose, { center: { x: 0, y: 0 }, scale: { x: 1 } }, tick, x[0] as number, s.clock.rttMs);
            const lock = s.latest.lock;
            frames.push({ tick, ready: feed.state.laser.ready, rock: lock.kind === LockKind.Rock && lock.id === g.rock });
            return ok;
        };
        // The lock is full before the touch; Q goes down just after it.
        await sim.run(((g.touch + 1 - now()) * 1000) / 30);
        const held = { ...w.combat.lockOf(of(a)) };
        expect(held).toMatchObject({ kind: LockKind.Rock, id: g.rock });
        expect(g.touch - held.since).toBeGreaterThanOrEqual(LOCK_TICKS);
        expect(ramOf(of(a).ship)).toEqual({ tick: g.touch, rock: g.rock });
        expect(frames.some((f) => f.rock && f.ready && f.tick < g.touch)).toBe(true); // READY on it till the touch
        a.bits = INPUT_FIRE_LASER;
        const sinces = new Set<number>();
        let gone = -1;
        for (let i = 0; i < 40; i++) {
            await sim.run(1000 / 30);
            const l = w.combat.lockOf(of(a));
            if (l.kind === LockKind.Rock && l.id === g.rock) sinces.add(l.since);
            else if (gone < 0) gone = now();
        }
        // Q on it fired nothing and moved nothing; it let go once the rock left the arc (it passes over A) or
        // broke, and the grace ran out.
        expect(w.combat.stats.shots).toBe(0);
        expect([...sinces]).toEqual([held.since]);
        expect(gone).toBeGreaterThan(g.touch);
        expect(gone).toBeLessThanOrEqual(g.touch + TELEGRAPH_TICKS + LOCK_GRACE_TICKS + 2);
        expect(w.combat.lockOf(of(a)).kind === LockKind.Rock && w.combat.lockOf(of(a)).id === g.rock).toBe(false);
        // The HUD said READY on it at no frame from the touch on (it hides that rock, #112).
        expect(frames.filter((f) => f.tick >= g.touch + 1 && f.ready)).toEqual([]);
    });
});
