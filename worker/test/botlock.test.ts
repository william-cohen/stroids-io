import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    LOCK_TICKS, LockKind, MsgType, SNAPSHOT_EVERY, Threat, decodeSnapshot, decodeWelcome, encodeHello, inArc, killShip, messageType,
    type ShipState, type Snapshot,
} from '@stroids/shared';
import { World } from '../src/World';

interface Ship { id: number; ship: ShipState; drive?: (t: number) => number }
interface Internals {
    players: Map<WebSocket, Ship>;
    bots: Set<Ship & { drive: (t: number) => number }>;
    combat: { lockOf(p: unknown): { kind: number; id: number; since: number }; lockerOf(p: unknown): unknown };
    brains: { stats: Record<string, number> };
}

/** A real World with one bot and an empty sky, stepped by hand; one person on a fake socket. */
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
    const snaps: Snapshot[] = [];
    let you = 0;
    const ws = {
        send(data: ArrayBuffer | Uint8Array) {
            const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
            if (messageType(copy) === MsgType.Welcome) you = decodeWelcome(copy)!.you;
            if (messageType(copy) === MsgType.Snapshot) snaps.push(decodeSnapshot(copy)!);
        },
        close() {}, readyState: 1,
    } as unknown as WebSocket;
    world.webSocketMessage(ws, encodeHello('P'));
    (world as unknown as { stopLoop(): void }).stopLoop();
    const person = w.players.get(ws)!;
    const bot = [...w.bots][0];
    expect(person.id).toBe(you);
    // Both out of spawn protection, still, in the middle of an empty sky.
    for (const s of [person.ship, bot.ship]) Object.assign(s, { shielded: false, shieldLinger: 0, vx: 0, vy: 0 });
    let tick = (world as unknown as { tick: number }).tick;
    if (tick % 2) tick++;
    const step = (n = 1) => { for (let i = 0; i < n; i++) world.step(++tick); };
    return { w, person, bot, snaps, step, tick: () => tick };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('locks between people and bots (a real World)', () => {
    it('a bot locked by a person hears of it on the tick the person does, and turns to break it', async () => {
        const s = await setup();
        Object.assign(s.person.ship, { x: 5000, y: 5000, angle: 0 });
        Object.assign(s.bot.ship, { x: 5300, y: 5000, angle: 1024 });
        s.step(SNAPSHOT_EVERY);
        const lock = s.w.combat.lockOf(s.person);
        expect(lock).toMatchObject({ kind: LockKind.Ship, id: s.bot.id, since: s.tick() });
        // The bot's warning is the same update the person's snapshot came from.
        expect(s.w.combat.lockerOf(s.bot)).toBe(s.person);
        expect(s.snaps.at(-1)!.lock).toEqual({ kind: LockKind.Ship, id: s.bot.id, since: s.tick() });
        const breaks = s.w.brains.stats.lockBreaks ?? 0;
        // The person keeps their nose where it is; within 3 s the bot is out of the arc and the lock gone.
        let lostAt = -1;
        for (let i = 0; i < 90 && lostAt < 0; i++) {
            s.step();
            if (s.w.combat.lockOf(s.person).kind === LockKind.None) lostAt = i;
        }
        expect(s.w.brains.stats.lockBreaks).toBeGreaterThan(breaks);
        expect(lostAt).toBeGreaterThan(0);
        expect(inArc(s.person.ship, s.bot.ship.x, s.bot.ship.y) && s.bot.ship.alive).toBe(false);
        console.log(`bot broke a lock held from 300 ahead after ${((lostAt + 1) / 30).toFixed(2)} s (a lock needs ${LOCK_TICKS / 30} s)`);
    });

    it('a person locked by a bot gets the threat byte: locking, then locked; a dead bot drops it at once', async () => {
        const s = await setup();
        s.bot.drive = () => 0; // hold still, nose on the person
        Object.assign(s.bot.ship, { x: 5000, y: 5000, angle: 0 });
        Object.assign(s.person.ship, { x: 5300, y: 5000, angle: 1024 });
        s.step(SNAPSHOT_EVERY);
        const since = s.tick();
        expect(s.w.combat.lockOf(s.bot)).toMatchObject({ kind: LockKind.Ship, id: s.person.id, since });
        const threat = () => s.snaps.at(-1)!.others.find((o) => o.id === s.bot.id)?.threat;
        expect(threat()).toBe(Threat.Locking);
        s.step(LOCK_TICKS - SNAPSHOT_EVERY);
        expect(threat()).toBe(Threat.Locking);
        s.step(SNAPSHOT_EVERY);
        expect(threat()).toBe(Threat.Locked);
        // The bot dies: its lock goes at the next update, and the person is told.
        killShip(s.bot.ship, s.tick());
        s.step(SNAPSHOT_EVERY);
        expect(s.w.combat.lockOf(s.bot).kind).toBe(LockKind.None);
        expect(threat() ?? Threat.None).toBe(Threat.None);
    });
});
