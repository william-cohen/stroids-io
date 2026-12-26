import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    ASTEROID_SEED, INPUT_THRUST, LifeEvent, MsgType, RESPAWN_TICKS, asteroidsNear, encodeInput, killShip,
    decodeEnter, decodeSnapshot, decodeWelcome, encodeHello, messageType,
} from '@stroids/shared';
import { ACE_COUNT, BOT_CROWD, BOT_NAMES, BOT_TARGET, COMPANY_RANGE, PLACE_MIN, botsWanted } from '../src/bots';
import { MAX_CATCH_UP, MAX_PLAYERS, World } from '../src/World';

interface Internals {
    players: Map<WebSocket, { id: number; ship: { x: number; y: number; alive: boolean; score: number } }>;
    bots: Set<{ id: number; name: string; drive: (t: number) => number; lastBits: number; ship: { x: number; y: number; vx: number; vy: number; alive: boolean; angle: number; shielded: boolean } }>;
    everyone: Set<{ id: number }>;
    lives: { step(p: { id: number }, bits: number, t: number, effects?: unknown): number };
    brains: { stats: Record<string, number>; recs: Array<{ mode: string; until: number; target?: unknown }>; hunting(): Array<{ ace: unknown; target: unknown }> };
    stopLoop(): void;
    tick: number;
}

/** The real World, stepped by hand on fake time, with people on fake sockets. */
async function setup(env: Record<string, unknown> = {}, seed = ASTEROID_SEED) {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', seed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { IDLE_TIMEOUT_MS: 1e9, ...env } as never);
    await vi.advanceTimersByTimeAsync(0);
    const w = world as unknown as Internals;
    let tick = 0;
    function join(name = 'P') {
        const got = { id: 0, enters: [] as Array<{ id: number; name: string }>, snaps: 0, closed: false };
        const ws = {
            send(data: ArrayBuffer | Uint8Array) {
                const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
                const type = messageType(copy);
                if (type === MsgType.Welcome) got.id = decodeWelcome(copy)!.you;
                if (type === MsgType.Enter) got.enters.push(decodeEnter(copy)!);
                if (type === MsgType.Snapshot) { got.snaps++; decodeSnapshot(copy); }
            },
            close() { got.closed = true; },
            readyState: 1,
        } as unknown as WebSocket;
        world.webSocketMessage(ws, encodeHello(name));
        return { ws, got, ship: () => w.players.get(ws)?.ship };
    }
    const leave = (c: { ws: WebSocket }) => world.webSocketClose(c.ws, 1000);
    const step = (n = 1) => { for (let i = 0; i < n; i++) world.step(++tick); };
    return { world, w, join, leave, step, setTick: (t: number) => { tick = t; w.tick = t; } };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('how many bots', () => {
    it('is none for an empty world, BOT_TARGET up to four people, and one fewer for each person past that', () => {
        expect([0, 1, 4, 5, 6, 19, 20, 21, 150].map((n) => botsWanted(n))).toEqual([0, 18, 18, 17, 16, 3, 2, 1, 0]);
        expect(botsWanted(1, 0)).toBe(0);
        expect(botsWanted(3, 5)).toBe(5);
        expect(botsWanted(7, 5)).toBe(2);
    });
});

describe('the bots in a World', () => {
    it('the first Hello adds them and the last leave removes them, and the loop stops with the last person', async () => {
        const s = await setup();
        expect(s.world.getStats()).toMatchObject({ players: 0, bots: 0 });
        const a = s.join('Alice');
        expect(s.world.getStats()).toMatchObject({ players: 1, bots: BOT_TARGET, loopRunning: true });
        const b = s.join('Bob');
        expect(s.world.getStats().bots).toBe(BOT_TARGET);
        s.leave(a);
        expect(s.world.getStats()).toMatchObject({ players: 1, bots: BOT_TARGET, loopRunning: true });
        s.leave(b);
        expect(s.world.getStats()).toMatchObject({ players: 0, bots: 0, loopRunning: false });
        expect(s.w.everyone.size).toBe(0);
        // The next person finds a fresh crowd.
        s.join('Carol');
        expect(s.world.getStats().bots).toBe(BOT_TARGET);
    });

    it('the fifth person takes one bot out, and so on down to none', async () => {
        const s = await setup();
        const people = Array.from({ length: 4 }, (_, i) => s.join(`P${i}`));
        expect(s.world.getStats().bots).toBe(BOT_TARGET);
        const fifth = s.join('P4');
        expect(s.world.getStats().bots).toBe(BOT_TARGET - 1);
        for (let i = 5; i < BOT_TARGET + BOT_CROWD; i++) s.join(`P${i}`);
        expect(s.world.getStats()).toMatchObject({ players: BOT_TARGET + BOT_CROWD, bots: 0 });
        // And back again as people leave.
        s.leave(fifth);
        for (const p of people) s.leave(p);
        expect(s.world.getStats()).toMatchObject({ players: BOT_TARGET + BOT_CROWD - 5, bots: 5 });
    });

    it('BOTS=0 makes none, whoever joins, and BOTS=n makes n', async () => {
        const off = await setup({ BOTS: 0 });
        off.join();
        off.step(60);
        expect(off.world.getStats()).toMatchObject({ players: 1, bots: 0 });
        expect(off.w.everyone.size).toBe(1);
        vi.useRealTimers();
        const three = await setup({ BOTS: 3 });
        three.join();
        expect(three.world.getStats().bots).toBe(3);
        const bad = await setup({ BOTS: 'lots' });
        bad.join();
        expect(bad.world.getStats().bots).toBe(BOT_TARGET);
    });

    it('bots never count toward the cap: a world full of people still fits them, and a person is refused only past MAX_PLAYERS', async () => {
        const s = await setup({ MAX_PLAYERS: 30, BOTS: BOT_TARGET });
        const people = Array.from({ length: 30 }, () => s.join());
        expect(people.every((p) => p.got.id > 0)).toBe(true);
        expect(s.world.getStats()).toMatchObject({ players: 30, bots: 0 }); // 30 people crowd them out
        const over = s.join();
        expect(over.got.id).toBe(0);
        expect(over.got.closed).toBe(true);
        // With room for people (a cap of 6 and 3 on), the bots are all there and one more person fits.
        vi.useRealTimers();
        const t = await setup({ MAX_PLAYERS: 6, BOTS: BOT_TARGET });
        const six = Array.from({ length: 6 }, () => t.join());
        expect(six.every((p) => p.got.id > 0)).toBe(true);
        expect(t.join().got.closed).toBe(true);
        expect(t.w.everyone.size).toBe(6 + t.world.getStats().bots);
    });

    it('a bot is placed at least PLACE_MIN from the person, within COMPANY_RANGE of them, and clear of rocks', async () => {
        for (const seed of [ASTEROID_SEED, 1, 2, 3, 4]) {
            const s = await setup({}, seed);
            const c = s.join();
            const me = c.ship()!;
            const index = (s.world as unknown as { lives: { index: Parameters<typeof asteroidsNear>[0] } }).lives.index;
            expect(s.w.bots.size).toBe(BOT_TARGET);
            for (const bot of s.w.bots) {
                const d = Math.hypot(bot.ship.x - me.x, bot.ship.y - me.y);
                expect(d).toBeGreaterThanOrEqual(PLACE_MIN);
                expect(d).toBeLessThanOrEqual(COMPANY_RANGE + 1);
                let rock = false;
                asteroidsNear(index, 0, bot.ship.x, bot.ship.y, 100, () => { rock = true; });
                expect(rock).toBe(false);
            }
            vi.useRealTimers();
        }
    });

    it('bots are named as bots, with names of our own, no two alike', async () => {
        const s = await setup();
        s.join();
        const names = [...s.w.bots].map((b) => b.name);
        expect(names.length).toBe(BOT_TARGET);
        for (const n of names) {
            expect(/^\[(bot|ace)\] /.test(n)).toBe(true);
            expect(BOT_NAMES).toContain(n.slice(6));
        }
        expect(new Set(names).size).toBe(BOT_TARGET);
        expect(names.every((n) => n.length <= 16)).toBe(true); // a person's name can't be longer; the client has room for it
    });

    it('a person sees them: they come in through Enter and the snapshot like any ship, with their [bot] or [ace] name', async () => {
        const s = await setup();
        const a = s.join();
        // Put the person in the middle of the bots' ring so some are in view soon.
        s.step(30 * 120);
        expect(a.got.snaps).toBeGreaterThan(0);
        expect(a.got.enters.length).toBeGreaterThan(0);
        for (const e of a.got.enters) expect(/^\[(bot|ace)\] /.test(e.name)).toBe(true);
        expect(a.got.enters.every((e) => e.id !== a.got.id)).toBe(true);
    });

    it('ids stay unique when a person gets the id a bot has, or the ids wrap', async () => {
        const s = await setup();
        const a = s.join();
        const botIds = [...s.w.bots].map((b) => b.id);
        expect(new Set(botIds).size).toBe(BOT_TARGET);
        expect(botIds.every((id) => id !== a.got.id)).toBe(true);
        (s.world as unknown as { nextId: number }).nextId = botIds[0];
        const b = s.join();
        expect(botIds).not.toContain(b.got.id);
        (s.world as unknown as { nextId: number }).nextId = 0xffff;
        const c = s.join();
        const all = [...s.w.everyone].map((p) => p.id);
        expect(new Set(all).size).toBe(all.length);
        expect(c.got.id).toBeGreaterThan(0);
    });

    it('a bot that dies comes back after 3 s, away from people, and the loop stays up', async () => {
        const s = await setup();
        s.join();
        s.step(30 * 400);
        const stats = s.world.getStats();
        expect(stats.deaths).toBeGreaterThan(0);
        expect(stats.lifeErrors).toBe(0);
        // Every bot is either alive or waiting out its 3 s.
        for (const b of s.w.bots) if (!b.ship.alive) expect((b.ship as unknown as { respawnTick: number }).respawnTick).toBeGreaterThan(s.w.tick);
    });

    it('after a stall past MAX_CATCH_UP every live bot gets the grace a person does, and they carry on', async () => {
        const s = await setup();
        s.join();
        await vi.advanceTimersByTimeAsync(5000); // the real loop
        expect(s.w.tick).toBeGreaterThan(100);
        const alive = [...s.w.everyone].filter((p) => (p as unknown as { ship: { alive: boolean } }).ship.alive).length;
        expect(alive).toBeGreaterThan(10);
        const before = s.world.getStats().graceGiven;
        vi.setSystemTime(Date.now() + ((MAX_CATCH_UP + 120) * 1000) / 30); // the world was stuck for 5 s
        await vi.advanceTimersByTimeAsync(100);
        expect(s.world.getStats().graceGiven - before).toBe(alive);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(s.world.getStats()).toMatchObject({ lifeErrors: 0, bots: BOT_TARGET, players: 1, loopRunning: true });
    });

    it('runs the same every time: the same seed and the same joins give the same bots, tick for tick', async () => {
        const run = async () => {
            vi.useRealTimers();
            const s = await setup();
            s.join();
            s.step(30 * 60);
            return [...s.w.bots].map((b) => [b.id, b.name, b.ship.x, b.ship.y, b.ship.alive]);
        };
        const first = await run();
        const second = await run();
        expect(second).toEqual(first);
        expect(first.length).toBe(BOT_TARGET);
    });

    it('behaves: over 4 worlds of 4 minutes rocks give them a minute or more, they sometimes die to rocks and to each other\'s bolts, and a person standing still sees one within 30 s', async () => {
        const lives: number[] = [];
        let firstViews = 0;
        let deaths = 0;
        let bolted = 0;
        for (const seed of [11, 22, 33, 44]) {
            vi.useRealTimers();
            const s = await setup({}, seed);
            // Which ships a bolt killed (#76): those deaths are not the rocks'.
            const shot = new Set<number>();
            const step = s.w.lives.step.bind(s.w.lives);
            s.w.lives.step = (p, bits, t, effects) => {
                const e = step(p, bits, t, effects);
                if (e === LifeEvent.Killed) shot.add(p.id);
                return e;
            };
            const a = s.join();
            const me = a.ship()!;
            const born = new Map<number, number>();
            const was = new Map<number, boolean>();
            let seen = false;
            for (let t = 1; t <= 30 * 240; t++) {
                s.step();
                me.alive = true; me.x = 5000; me.y = 5000; // a ghost that stays put
                for (const b of s.w.bots) {
                    if (was.get(b.id) === undefined) born.set(b.id, t);
                    if (was.get(b.id) && !b.ship.alive) {
                        lives.push((t - born.get(b.id)!) / 30);
                        if (shot.delete(b.id)) bolted++;
                        else deaths++;
                    }
                    if (was.get(b.id) === false && b.ship.alive) born.set(b.id, t);
                    was.set(b.id, b.ship.alive);
                    if (t <= 30 * 30 && b.ship.alive && Math.hypot(b.ship.x - 5000, b.ship.y - 5000) < 1000) seen = true;
                }
            }
            for (const b of s.w.bots) if (b.ship.alive) lives.push((30 * 240 - born.get(b.id)!) / 30);
            if (seen) firstViews++;
        }
        // Bolts end most lives now (#76), so a median of lives no longer says how they fly among rocks. The time
        // flown per rock death does: 90 s is a median of a minute at a steady rate (60 / ln 2). It was 231 s here.
        const lived = lives.reduce((a, l) => a + l, 0);
        expect(lived / deaths).toBeGreaterThanOrEqual(90);
        expect(deaths).toBeGreaterThan(0); // they are not perfect
        expect(bolted).toBeGreaterThan(0); // and they fight
        expect(firstViews).toBeGreaterThanOrEqual(3);
    });

    it('with the launcher (#79) they fire missiles on a lock, and one chased runs, behind a rock when there is one', async () => {
        vi.useRealTimers();
        const s = await setup({}, 11);
        const missiles = (s.w as unknown as { missiles: { stats: Record<string, number> } }).missiles;
        const a = s.join();
        const me = a.ship()!;
        for (let t = 1; t <= 30 * 240; t++) {
            for (const b of s.w.bots) (b.ship as { missile?: boolean }).missile = true;
            s.step();
            me.alive = true; me.x = 5000; me.y = 5000; // a ghost that stays put
        }
        const { fired, ships, rocks } = missiles.stats;
        const { flights, shelters } = s.w.brains.stats;
        process.stdout.write(`${JSON.stringify({ fired, ships, rocks, flights, shelters })}\n`);
        expect(fired).toBeGreaterThan(5);
        expect(ships).toBeGreaterThan(0); // they hit
        expect(ships).toBeLessThan(fired); // and they escape some
        expect(flights).toBeGreaterThan(0);
        expect(shelters).toBeGreaterThan(0);
    });

    it('with BOTS=0 a World is exactly as before: nobody extra in the snapshots, and the stats say so', async () => {
        const s = await setup({ BOTS: 0, MAX_PLAYERS: MAX_PLAYERS });
        const a = s.join();
        const b = s.join();
        s.step(60);
        expect(s.world.getStats()).toMatchObject({ players: 2, bots: 0 });
        expect(s.w.everyone.size).toBe(2);
        expect(a.got.enters.every((e) => e.id === b.got.id)).toBe(true);
        expect(b.got.enters.every((e) => e.id === a.got.id)).toBe(true);
    });

    describe('what the attack on #81 found', () => {
        it('F1: a brain that throws costs that bot its input for the tick, and nothing else: people fly, snapshots go out, it is counted and logged', async () => {
            const s = await setup();
            const a = s.join('A');
            s.step(10);
            const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
            [...s.w.bots][3].drive = () => { throw new Error('brain bug'); };
            const me = a.ship()!;
            s.world.webSocketMessage(a.ws, encodeInput(1, 12, INPUT_THRUST));
            const before = { x: me.x, y: me.y };
            const snaps = a.got.snaps;
            const lifeErrors = s.world.getStats().lifeErrors;
            expect(() => s.step(60)).not.toThrow();
            expect(Math.hypot(me.x - before.x, me.y - before.y)).toBeGreaterThan(5); // A held thrust and flew
            expect(a.got.snaps - snaps).toBe(30); // a snapshot every 2 ticks, none lost
            expect(s.world.getStats().lifeErrors - lifeErrors).toBe(60); // one a tick, counted
            expect(errors).toHaveBeenCalled();
            // The bot with the bug flies nothing; the others carry on.
            expect([...s.w.bots][3].lastBits).toBe(0);
        });

        it('F2: every respawn is counted, a bot\'s and a person\'s, and a bot comes back as a person does: still, shielded, not flown on its respawn tick', async () => {
            const s = await setup();
            const a = s.join('A');
            s.step(5);
            const bot = [...s.w.bots][0];
            const person = [...s.w.players.values()][0] as unknown as { ship: typeof bot.ship & { shielded: boolean; respawnTick: number } };
            const deadAt = 5;
            killShip(bot.ship as never, deadAt);
            killShip(person.ship as never, deadAt);
            const before = s.world.getStats().respawns;
            s.world.webSocketMessage(a.ws, encodeInput(1, 7, INPUT_THRUST)); // A holds thrust: a person flown on its respawn tick would move
            s.step(RESPAWN_TICKS - 1); // up to the tick before
            expect(bot.ship.alive || person.ship.alive).toBe(false);
            s.step(1); // the respawn tick
            expect(bot.ship.alive && person.ship.alive).toBe(true);
            expect(s.world.getStats().respawns - before).toBe(2);
            for (const ship of [bot.ship, person.ship]) {
                expect([ship.vx, ship.vy, ship.shielded]).toEqual([0, 0, true]);
            }
            void a;
        });

        it('F3: bots stop fighting a ship that has left the world', async () => {
            const s = await setup();
            const a = s.join('A');
            s.step(10);
            const me = a.ship()!;
            for (const b of s.w.bots) { b.ship.x = me.x + 150; b.ship.y = me.y + 100; b.ship.vx = 0; b.ship.vy = 0; }
            const target = [...s.w.players.values()][0];
            for (const r of s.w.brains.recs) { r.mode = 'engage'; r.target = target; r.until = 10 + 600; }
            s.join('B'); // so the world, and the bots, carry on after A goes
            s.leave(a);
            s.step(200);
            const chasing = s.w.brains.recs.filter((r) => r.mode === 'engage' && r.target === target).length;
            expect(chasing).toBe(0);
        });

        it('every ship that leaves, a bot or a person, goes through removeShip', async () => {
            const s = await setup({ IDLE_TIMEOUT_MS: 1000 });
            const a = s.join('A');
            const removed: number[] = [];
            const w = s.world as unknown as { removeShip(p: { id: number }): void };
            const orig = w.removeShip.bind(s.world);
            w.removeShip = (p) => { removed.push(p.id); orig(p); };
            const botId = [...s.w.bots][0].id;
            s.world.removeBot([...s.w.bots][0] as never);
            const b = s.join('B');
            s.leave(b); // closed
            expect(removed).toEqual([botId, b.got.id]);
            // Kicked for idleness (the loop's own closeIdle) takes the same road.
            vi.setSystemTime(Date.now() + 60_000);
            s.step(30);
            expect(removed).toContain(a.got.id);
            expect(s.w.everyone.has([...s.w.players.values()][0] ?? ({} as never))).toBe(false);
        });
    });
});

describe('aces (#107)', () => {
    const tagged = (s: Awaited<ReturnType<typeof setup>>, tag: string) => [...s.w.bots].filter((b) => b.name.startsWith(tag));

    it('three of a full set are aces, tagged [ace] where the others say [bot], and stay three as people crowd in and out', async () => {
        const s = await setup();
        const first = s.join('A');
        expect(tagged(s, '[ace] ').length).toBe(ACE_COUNT);
        expect(tagged(s, '[bot] ').length).toBe(BOT_TARGET - ACE_COUNT);
        // Names are one pool: no ace shares a name with another bot.
        expect(new Set([...s.w.bots].map((b) => b.name.slice(6))).size).toBe(BOT_TARGET);
        const crowd = Array.from({ length: BOT_CROWD + 8 }, (_, i) => s.join(`P${i}`));
        expect(s.world.getStats().bots).toBe(BOT_TARGET - 9);
        expect(tagged(s, '[ace] ').length).toBe(ACE_COUNT); // the farthest ordinary bot goes first
        for (const c of crowd) s.leave(c);
        expect(s.world.getStats().bots).toBe(BOT_TARGET);
        expect(tagged(s, '[ace] ').length).toBe(ACE_COUNT);
        s.leave(first);
    });

    it('a smaller set (BOTS below the full count) has none: a test or a load run is not a fight with aces', async () => {
        const s = await setup({ BOTS: BOT_TARGET - 1 });
        s.join();
        expect(s.world.getStats().bots).toBe(BOT_TARGET - 1);
        expect(tagged(s, '[ace] ').length).toBe(0);
    });

    it('no two aces are after one ship at once, over three minutes among two people, and they do go hunting', async () => {
        const s = await setup({}, 7);
        s.join('A');
        s.join('B');
        let hunts = 0;
        for (let t = 0; t < 30 * 180; t += 3) {
            s.step(3);
            const targets = s.w.brains.hunting().map((h) => h.target);
            hunts += targets.length;
            expect(new Set(targets).size).toBe(targets.length);
        }
        expect(hunts).toBeGreaterThan(0);
    }, 60_000);
});
