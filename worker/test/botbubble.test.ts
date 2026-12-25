/**
 * A bot's bubble (#78) works as a person's does: it blocks one bolt, is down for 3 s, blocks again,
 * and is gone with the life. Bots go through the same `Lives.step` as people (and come back through
 * `Lives.respawn`, a second road to life), so this runs a real World with one bot and one person.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    BUBBLE_RECHARGE_TICKS, KILL_POINTS, LockKind, MsgType, RESPAWN_TICKS, ShotResult, TELEGRAPH_TICKS, Upgrade, applyUpgrade, decodeWelcome, encodeHello, messageType,
    type ShipState,
} from '@stroids/shared';
import type { Bolt, Combat } from '../src/Combat';
import { World } from '../src/World';

interface Ship { id: number; ship: ShipState; visible: Set<Ship>; lastBits: number }
interface Internals {
    players: Map<WebSocket, Ship>;
    bots: Set<Ship & { drive: (t: number) => number }>;
    everyone: Set<Ship>;
    combat: Combat<Ship>;
    trySendTo: (p: Ship, msg: ArrayBuffer) => void;
}

async function setup() {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', 0x5eed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { IDLE_TIMEOUT_MS: 1e9, BOTS: 1 } as never, Date.now, 0);
    await vi.advanceTimersByTimeAsync(0);
    const w = world as unknown as Internals;
    let you = 0;
    const ws = {
        send(data: ArrayBuffer | Uint8Array) {
            const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
            if (messageType(copy) === MsgType.Welcome) you = decodeWelcome(copy)!.you;
        },
        close() {}, readyState: 1,
    } as unknown as WebSocket;
    world.webSocketMessage(ws, encodeHello('P'));
    (world as unknown as { stopLoop(): void }).stopLoop();
    const person = w.players.get(ws)!;
    const bot = [...w.bots][0];
    expect(person.id).toBe(you);
    for (const s of [person.ship, bot.ship]) Object.assign(s, { shielded: false, shieldLinger: 0, vx: 0, vy: 0 });
    // The bot holds still while it lives, so it is where the test left it; its brain still brings it back.
    const brain = bot.drive;
    bot.drive = (t) => (bot.ship.alive ? 0 : brain(t));
    let tick = (world as unknown as { tick: number }).tick;
    if (tick % 2) tick++;
    const step = (n = 1) => { for (let i = 0; i < n; i++) world.step(++tick); };
    /** The person fires a decided bolt at the bot now; it lands TELEGRAPH_TICKS later. */
    const fire = () => {
        const b: Bolt<Ship> = { aim: { kind: LockKind.Ship, id: bot.id, since: 0 }, target: bot, result: ShotResult.Ship, struck: bot.id };
        w.combat.shoot(person, b, tick, w.everyone, w.trySendTo);
        return tick + TELEGRAPH_TICKS;
    };
    return { w, person, bot, step, fire, tick: () => tick };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a bot's bubble (a real World)", () => {
    it('blocks one bolt, is down for 3 s, then blocks again, and a second bolt inside the 3 s kills and credits the shooter', async () => {
        const s = await setup();
        applyUpgrade(s.bot.ship, Upgrade.Bubble);
        const score0 = s.person.ship.score;

        // First bolt: absorbed.
        const t1 = s.tick();
        const l1 = t1 + TELEGRAPH_TICKS;
        const fired1 = fireAt(s);
        expect(fired1).toBe(l1);
        s.step(TELEGRAPH_TICKS);
        expect(s.tick()).toBe(l1);
        expect(s.bot.ship).toMatchObject({ alive: true, bubble: true, bubbleReadyTick: l1 + BUBBLE_RECHARGE_TICKS });

        // 1 s later a second one lands inside the recharge: dead, loadout gone, the kill the person's.
        s.step(30);
        const l2 = fireAt(s);
        expect(l2).toBeLessThan(l1 + BUBBLE_RECHARGE_TICKS);
        s.step(TELEGRAPH_TICKS);
        expect(s.bot.ship).toMatchObject({ alive: false, bubble: false, bubbleReadyTick: 0, lasers: 1 });
        // The killer's points land TELEGRAPH_TICKS after the kill, on the person.
        s.step(TELEGRAPH_TICKS);
        expect(s.person.ship.score - score0).toBeGreaterThanOrEqual(KILL_POINTS);
    });

    it('is back up after 3 s, and blocks the next bolt', async () => {
        const s = await setup();
        applyUpgrade(s.bot.ship, Upgrade.Bubble);
        const l1 = fireAt(s);
        s.step(TELEGRAPH_TICKS);
        const ready = s.bot.ship.bubbleReadyTick;
        expect(ready).toBe(l1 + BUBBLE_RECHARGE_TICKS);
        // A bolt landing on the very tick it returns is blocked.
        s.step(ready - TELEGRAPH_TICKS - s.tick());
        const l2 = fireAt(s);
        expect(l2).toBe(ready);
        s.step(TELEGRAPH_TICKS);
        expect(s.bot.ship).toMatchObject({ alive: true, bubble: true, bubbleReadyTick: ready + BUBBLE_RECHARGE_TICKS });
    });

    it('is gone on death: the bot comes back through Lives.respawn with no bubble', async () => {
        const s = await setup();
        applyUpgrade(s.bot.ship, Upgrade.Bubble);
        // Pop it, then kill it while it is down.
        fireAt(s);
        s.step(TELEGRAPH_TICKS);
        s.step(20);
        fireAt(s);
        s.step(TELEGRAPH_TICKS);
        expect(s.bot.ship.alive).toBe(false);
        const died = s.tick();
        // Its brain brings it back when its time is up (World's Lives.respawn), bare.
        s.step(RESPAWN_TICKS + 2);
        expect(s.bot.ship.alive).toBe(true);
        expect(s.bot.ship.respawnTick).toBeGreaterThanOrEqual(died + RESPAWN_TICKS);
        expect(s.bot.ship).toMatchObject({ bubble: false, bubbleReadyTick: 0, lasers: 1 });
        // Spawn-protected, it takes no hit; once that is over, a bolt on the bare ship kills at once.
        expect(s.bot.ship.shielded).toBe(true);
        s.bot.ship.shielded = false;
        fireAt(s);
        s.step(TELEGRAPH_TICKS);
        expect(s.bot.ship.alive).toBe(false);
    });
});

/** Fire a decided bolt from the person at the bot on the current tick; returns its landing tick. */
function fireAt(s: Awaited<ReturnType<typeof setup>>): number {
    return s.fire();
}
