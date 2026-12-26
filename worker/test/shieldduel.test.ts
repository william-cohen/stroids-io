/**
 * Two ships duelling, one with a bubble (#111): what happens, shot by shot. The real World, two ships
 * through `addBot` (a person's input path), 300 apart in an empty sky, both holding Q, the bolts rolled
 * as in play (seeded); the bubbled one turns to face the other 0 to 2.5 s late. Each shot uses the lock
 * up, so both fire every 2 s; the bubble is down 5 s after it takes a bolt, so the bubbled ship's armour
 * is one bolt, not one per shot.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUBBLE_RECHARGE_TICKS, INPUT_FIRE_LASER, LOCK_TICKS, ShotResult, TELEGRAPH_TICKS, applyUpgrade, Upgrade, type ShipState } from '@stroids/shared';
import type { Bolt, Combat } from '../src/Combat';
import { World } from '../src/World';
import { rng } from './balance';

interface Ship { id: number; name: string; ship: ShipState; visible: Set<Ship>; lastBits: number }

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function duel(seed: number, late: number) {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockImplementation(rng(seed));
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', 0x5eed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { IDLE_TIMEOUT_MS: 1e9, BOTS: 0 } as never, Date.now, 0);
    await vi.advanceTimersByTimeAsync(0);
    const combat = (world as unknown as { combat: Combat<Ship> }).combat;
    const a = world.addBot('Bare', () => (a.ship.alive ? INPUT_FIRE_LASER : 0), { x: 5000, y: 5000 }) as unknown as Ship;
    const b = world.addBot('Bubbled', () => (b.ship.alive ? INPUT_FIRE_LASER : 0), { x: 5300, y: 5000 }) as unknown as Ship;
    Object.assign(a.ship, { x: 5000, y: 5000, angle: 0, vx: 0, vy: 0, shielded: false, shieldLinger: 0 });
    Object.assign(b.ship, { x: 5300, y: 5000, angle: late ? 0 : 2048, vx: 0, vy: 0, shielded: false, shieldLinger: 0 });
    applyUpgrade(b.ship, Upgrade.Bubble);
    const log: string[] = [];
    const events: Array<{ t: number; who: string; what: string }> = [];
    let tick = (world as unknown as { tick: number }).tick;
    const t0 = tick;
    const s = (t: number) => ((t - t0) / 30).toFixed(2).padStart(5);
    const shoot = combat.shoot.bind(combat);
    combat.shoot = (shooter: Ship, bolt: Bolt<Ship>, t: number, ...rest) => {
        const what = bolt.result === ShotResult.Ship ? 'on target' : bolt.result === ShotResult.Rock ? 'a rock' : 'wide';
        log.push(`${s(t)} s  ${shooter.name} fires: ${what}, lands ${s(t + TELEGRAPH_TICKS)} s`);
        events.push({ t, who: shooter.name, what: `fire ${what}` });
        shoot(shooter, bolt, t, ...rest);
    };
    let bubbleReady = b.ship.bubbleReadyTick;
    let aliveA = true, aliveB = true;
    for (let i = 0; i < 30 * 12 && aliveA && aliveB; i++) {
        // The bubbled ship turns in `late` ticks after the other.
        if (tick - t0 === late) b.ship.angle = 2048;
        world.step(++tick);
        if (b.ship.bubbleReadyTick !== bubbleReady) {
            bubbleReady = b.ship.bubbleReadyTick;
            if (b.ship.alive) {
                log.push(`${s(tick)} s  Bubbled's bubble takes the bolt; back at ${s(bubbleReady)} s`);
                events.push({ t: tick, who: 'Bubbled', what: 'bubble took it' });
            }
        }
        if (aliveA && !a.ship.alive) { aliveA = false; log.push(`${s(tick)} s  Bare dies`); events.push({ t: tick, who: 'Bare', what: 'dies' }); }
        if (aliveB && !b.ship.alive) { aliveB = false; log.push(`${s(tick)} s  Bubbled dies`); events.push({ t: tick, who: 'Bubbled', what: 'dies' }); }
    }
    return { log, events, winner: aliveA ? 'Bare' : aliveB ? 'Bubbled' : 'nobody' };
}

describe('a duel, one ship with a bubble (#111)', () => {
    it('shot by shot: both fire every 2 s; the bubble takes one bolt, the next one 2 s on gets through', async () => {
        const wins: Record<string, number> = {};
        for (const [seed, late] of [[1, 0], [2, 15], [3, 30], [4, 45], [5, 60], [6, 75]]) {
            const d = await duel(seed, late);
            wins[d.winner] = (wins[d.winner] ?? 0) + 1;
            console.log(`seed ${seed}, Bubbled turns in ${late / 30} s late: ${d.winner} wins\n  ${d.log.join('\n  ')}`);
            // Each ship's shots are 2 s apart, every one (no cooldown, the lock is the charge).
            for (const who of ['Bare', 'Bubbled']) {
                const ts = d.events.filter((e) => e.who === who && e.what.startsWith('fire')).map((e) => e.t);
                for (let i = 1; i < ts.length; i++) expect(ts[i] - ts[i - 1]).toBe(LOCK_TICKS);
            }
            // A bolt on the bubbled ship while its bubble is down kills it: the bubble is one bolt per 5 s.
            const took = d.events.filter((e) => e.what === 'bubble took it').map((e) => e.t);
            for (let i = 1; i < took.length; i++) expect(took[i] - took[i - 1]).toBeGreaterThanOrEqual(BUBBLE_RECHARGE_TICKS);
        }
        console.log('wins', JSON.stringify(wins));
    });
});
