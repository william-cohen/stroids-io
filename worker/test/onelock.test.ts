/**
 * The lock is the charge (#111), against the real World: no cooldowns. Hold a ship in the cone for
 * LOCK_TICKS (2 s) and the laser fires; for MISSILE_LOCK_TICKS (3 s) and the missile can. Either shot
 * uses the lock up and it starts again from nothing on the same target. Two ships through `addBot`
 * (the same input path as a person's, Lives.step to Combat and Missiles), in an empty sky, the
 * shooter's keys set by the test, every bolt rolled wide so the target lives on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, LASER_VOLLEY_TICKS, LOCK_TICKS, LockKind, MISSILE_LOCK_TICKS, Threat,
    type MissileState, type ShipState,
} from '@stroids/shared';
import type { Bolt, Combat } from '../src/Combat';
import type { Missiles } from '../src/Missiles';
import { World } from '../src/World';

interface Ship { id: number; ship: ShipState; visible: Set<Ship>; lastBits: number }
interface Internals {
    combat: Combat<Ship>;
    missiles: Missiles<Ship>;
    tick: number;
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function setup() {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    // Every bolt flies wide (a roll of 0.99 against 80%), so the target lives through the test.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', 0x5eed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { IDLE_TIMEOUT_MS: 1e9, BOTS: 0 } as never, Date.now, 0);
    await vi.advanceTimersByTimeAsync(0);
    const w = world as unknown as Internals;
    let keys = 0;
    const a = world.addBot('A', () => keys, { x: 5000, y: 5000 }) as unknown as Ship;
    const b = world.addBot('B', () => 0, { x: 5300, y: 5000 }) as unknown as Ship;
    for (const s of [a.ship, b.ship]) Object.assign(s, { x: s === a.ship ? 5000 : 5300, y: 5000, angle: 0, vx: 0, vy: 0, shielded: false, shieldLinger: 0 });
    a.ship.missile = true;
    // What fired when: the World's own Combat.shoot and Missiles.launch, recorded.
    const bolts: number[] = [];
    const missiles: number[] = [];
    const shoot = w.combat.shoot.bind(w.combat);
    w.combat.shoot = (shooter: Ship, bolt: Bolt<Ship>, t: number, ...rest) => {
        if (shooter === a) bolts.push(t);
        shoot(shooter, bolt, t, ...rest);
    };
    const launch = w.missiles.launch.bind(w.missiles);
    w.missiles.launch = (shooter: Ship, target: Ship, t: number): MissileState => {
        missiles.push(t);
        const m = launch(shooter, target, t);
        // It would kill B before the test is done: it flies off instead, aimed at nothing.
        m.target = 0;
        m.angle = 2048;
        return m;
    };
    let tick = w.tick;
    if (tick % 2) world.step(++tick);
    const step = (n = 1) => { for (let i = 0; i < n; i++) world.step(++tick); };
    // The first snapshot tick starts the lock.
    step(2);
    const since = w.combat.lockOf(a).since;
    expect(w.combat.lockOf(a)).toMatchObject({ kind: LockKind.Ship, id: b.id });
    /** Step until tick `t`. */
    const to = (t: number) => step(t - tick);
    return {
        world, w, a, b, bolts, missiles, since, to, step,
        get t() { return tick; },
        keys: (k: number) => { keys = k; },
    };
}

describe('One lock (#111): the lock is the charge', () => {
    it('Q held fires the laser at exactly 2 s of lock, not before, then every 2 s while held', async () => {
        const s = await setup();
        s.keys(INPUT_FIRE_LASER);
        s.to(s.since + LOCK_TICKS - 1);
        expect(s.bolts).toEqual([]);
        s.to(s.since + LOCK_TICKS);
        expect(s.bolts).toEqual([s.since + LOCK_TICKS]);
        // The shot used the lock up: it starts again, on the same ship, from that tick.
        expect(s.w.combat.lockOf(s.a)).toMatchObject({ kind: LockKind.Ship, id: s.b.id, since: s.since + LOCK_TICKS });
        s.to(s.since + 3 * LOCK_TICKS);
        expect(s.bolts).toEqual([s.since + LOCK_TICKS, s.since + 2 * LOCK_TICKS, s.since + 3 * LOCK_TICKS]);
    });

    it('E held fires the missile at exactly 3 s of lock, not before; the laser not at all', async () => {
        const s = await setup();
        s.keys(INPUT_FIRE_MISSILE);
        s.to(s.since + MISSILE_LOCK_TICKS - 1);
        expect(s.missiles).toEqual([]);
        s.to(s.since + MISSILE_LOCK_TICKS);
        expect(s.missiles).toEqual([s.since + MISSILE_LOCK_TICKS]);
        expect(s.w.combat.lockOf(s.a).since).toBe(s.since + MISSILE_LOCK_TICKS);
        s.to(s.since + 2 * MISSILE_LOCK_TICKS);
        expect(s.missiles).toEqual([s.since + MISSILE_LOCK_TICKS, s.since + 2 * MISSILE_LOCK_TICKS]);
        expect(s.bolts).toEqual([]);
    });

    it('fire the laser at 2 s, and the missile needs 3 s more', async () => {
        const s = await setup();
        s.keys(INPUT_FIRE_LASER);
        s.to(s.since + LOCK_TICKS);
        expect(s.bolts).toEqual([s.since + LOCK_TICKS]);
        s.keys(INPUT_FIRE_MISSILE);
        s.to(s.since + LOCK_TICKS + MISSILE_LOCK_TICKS - 1);
        expect(s.missiles).toEqual([]);
        s.to(s.since + LOCK_TICKS + MISSILE_LOCK_TICKS);
        expect(s.missiles).toEqual([s.since + LOCK_TICKS + MISSILE_LOCK_TICKS]);
    });

    it('losing the target at 59 ticks loses the charge: the next lock starts from nothing', async () => {
        const s = await setup();
        s.keys(INPUT_FIRE_LASER);
        s.to(s.since + LOCK_TICKS - 9);
        // Out of range, for longer than the grace, just before the lock would have charged.
        s.b.ship.x = 9000;
        s.to(s.since + LOCK_TICKS - 1);
        expect(s.w.combat.lockOf(s.a).kind).toBe(LockKind.None);
        s.b.ship.x = 5300;
        s.step(2);
        const again = s.w.combat.lockOf(s.a).since;
        expect(again).toBeGreaterThan(s.since + LOCK_TICKS - 1);
        s.to(again + LOCK_TICKS - 1);
        expect(s.bolts).toEqual([]);
        s.to(again + LOCK_TICKS);
        expect(s.bolts).toEqual([again + LOCK_TICKS]);
    });

    it('three lasers: the volley finishes, 5 ticks apart, on the lock it used up; the next 2 s after the first bolt', async () => {
        const s = await setup();
        s.a.ship.lasers = 3;
        s.keys(INPUT_FIRE_LASER);
        const t0 = s.since + LOCK_TICKS;
        s.to(t0 + LOCK_TICKS);
        expect(s.bolts).toEqual([t0, t0 + LASER_VOLLEY_TICKS, t0 + 2 * LASER_VOLLEY_TICKS, t0 + LOCK_TICKS]);
    });

    it('Q and E pressed together on a lock that has charged both fire the missile, not the laser: one shot per lock', async () => {
        const s = await setup();
        const t0 = s.since + MISSILE_LOCK_TICKS + 10;
        s.to(t0 - 1);
        s.keys(INPUT_FIRE_LASER | INPUT_FIRE_MISSILE);
        s.to(t0);
        expect(s.missiles).toEqual([t0]);
        expect(s.bolts).toEqual([]);
        // Both still held: the laser charges first, at 2 s, so that is what goes next.
        s.to(t0 + LOCK_TICKS);
        expect(s.bolts).toEqual([t0 + LOCK_TICKS]);
        expect(s.missiles).toEqual([t0]);
    });

    it('the one locked sees LOCKING, LOCKED at 2 s, and LOCKING again after each shot', async () => {
        const s = await setup();
        const threat = () => s.w.combat.threat(s.a, s.b, s.t);
        s.to(s.since + LOCK_TICKS - 2);
        expect(threat()).toBe(Threat.Locking);
        s.to(s.since + LOCK_TICKS);
        expect(threat()).toBe(Threat.Locked);
        s.keys(INPUT_FIRE_LASER);
        s.step(1);
        expect(s.bolts).toEqual([s.since + LOCK_TICKS + 1]);
        expect(threat()).toBe(Threat.Locking);
    });
});
