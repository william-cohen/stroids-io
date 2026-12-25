import { describe, expect, it, vi } from 'vitest';
import {
    GAME_SIZE, MsgType, SNAPSHOT_EVERY, VIEW_LEAVE_MARGIN, VIEW_RADIUS,
    decodeEnter, decodeLeave, decodeSnapshot, encodeHello, messageType, snapshotBytes,
    type Snapshot,
} from '@stroids/shared';
import { World } from '../src/World';

type Event =
    | { kind: 'enter'; id: number; name: string }
    | { kind: 'leave'; id: number }
    | { kind: 'snapshot'; snap: Snapshot; bytes: number };

interface Guest {
    ws: WebSocket;
    events: Event[];
    id: number;
    ship: { x: number; y: number; vx: number; vy: number };
}

/** The real World, stepped by hand: no timers, no network, ships placed where the test says. */
async function setup() {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    const storage = new Map<string, unknown>();
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { BOTS: 0 } as never);
    await vi.advanceTimersByTimeAsync(0);
    const internals = world as unknown as {
        players: Map<WebSocket, { id: number; ship: Guest['ship'] }>;
        stopLoop(): void;
    };
    let tick = 0;
    const guests: Guest[] = [];

    function join(name: string, x: number, y: number): Guest {
        const events: Event[] = [];
        const ws = {
            send(data: ArrayBuffer | Uint8Array) {
                const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
                const type = messageType(copy);
                if (type === MsgType.Enter) events.push({ kind: 'enter', ...decodeEnter(copy)! });
                else if (type === MsgType.Leave) events.push({ kind: 'leave', ...decodeLeave(copy)! });
                else if (type === MsgType.Snapshot) events.push({ kind: 'snapshot', snap: decodeSnapshot(copy)!, bytes: copy.byteLength });
            },
            close() {},
            readyState: 1,
        } as unknown as WebSocket;
        world.webSocketMessage(ws, encodeHello(name));
        internals.stopLoop();
        const p = internals.players.get(ws)!;
        const g: Guest = { ws, events, id: p.id, ship: p.ship };
        guests.push(g);
        place(g, x, y);
        return g;
    }

    function place(g: Guest, x: number, y: number): void {
        g.ship.x = x; g.ship.y = y; g.ship.vx = 0; g.ship.vy = 0;
    }

    /** Step through the next snapshot tick (ships keep their placed positions: no input, no velocity). */
    function snapshot(): void {
        do {
            tick++;
            world.step(tick);
        } while (tick % SNAPSHOT_EVERY !== 0);
    }

    function leave(g: Guest): void {
        world.webSocketClose(g.ws, 1000);
        internals.stopLoop();
    }

    function setNextId(id: number): void {
        (world as unknown as { nextId: number }).nextId = id;
    }

    return { world, join, place, snapshot, leave, guests, setNextId, done: () => vi.useRealTimers() };
}

/** What a client following the protocol believes it can see, checking the protocol as it goes. */
function follow(events: Event[]): { seen: Array<Set<number>>; names: Map<number, string> } {
    const known = new Map<number, string>();
    const seen: Array<Set<number>> = [];
    for (const e of events) {
        if (e.kind === 'enter') {
            expect(known.has(e.id), `Enter for ${e.id} already in view`).toBe(false);
            known.set(e.id, e.name);
        } else if (e.kind === 'leave') {
            expect(known.has(e.id), `Leave for ${e.id} not in view`).toBe(true);
            known.delete(e.id);
        } else {
            // Exactly the ships it was told about, no more, no fewer.
            expect(new Set(e.snap.others.map((o) => o.id))).toEqual(new Set(known.keys()));
            seen.push(new Set(known.keys()));
        }
    }
    return { seen, names: known };
}

const snapshots = (g: Guest) => g.events.filter((e): e is Extract<Event, { kind: 'snapshot' }> => e.kind === 'snapshot');

describe('interest management', () => {
    it('sends nothing about ships out of view, and Enter (with the name) before the first snapshot that has one', async () => {
        const s = await setup();
        const a = s.join('Ada', 5000, 5000);
        const b = s.join('Bo', 5000 + VIEW_RADIUS + 1, 5000); // a unit too far
        s.snapshot();
        expect(a.events.map((e) => e.kind)).toEqual(['snapshot']);
        expect(snapshots(a)[0].snap.others).toEqual([]);

        s.place(b, 5000 + VIEW_RADIUS, 5000); // exactly on the edge: in
        s.snapshot();
        expect(a.events.slice(1).map((e) => e.kind)).toEqual(['enter', 'snapshot']);
        expect(a.events[1]).toEqual({ kind: 'enter', id: b.id, name: 'Bo' });
        expect(b.events.slice(1)).toEqual([{ kind: 'enter', id: a.id, name: 'Ada' }, expect.objectContaining({ kind: 'snapshot' })]);

        s.snapshot();
        // Names are sent once: the next snapshots carry only ships.
        expect(a.events.slice(3).map((e) => e.kind)).toEqual(['snapshot']);
        s.done();
    });

    it('Leave when a ship flies out, Enter again (with its name) when it comes back', async () => {
        const s = await setup();
        const a = s.join('Ada', 5000, 5000);
        const b = s.join('Bo', 5200, 5000);
        s.snapshot();
        s.place(b, 5000 + VIEW_RADIUS + VIEW_LEAVE_MARGIN + 1, 5000);
        s.snapshot();
        s.snapshot();
        s.place(b, 5000 + VIEW_RADIUS - 1, 5000);
        s.snapshot();
        expect(a.events.map((e) => e.kind)).toEqual(['enter', 'snapshot', 'leave', 'snapshot', 'snapshot', 'enter', 'snapshot']);
        const { seen, names } = follow(a.events);
        expect(seen.map((x) => x.size)).toEqual([1, 0, 0, 1]);
        expect(names.get(b.id)).toBe('Bo');
        s.done();
    });

    it('a ship hovering at the edge does not flicker: it stays until VIEW_LEAVE_MARGIN past it', async () => {
        const s = await setup();
        const a = s.join('Ada', 5000, 5000);
        const b = s.join('Bo', 5000 + VIEW_RADIUS - 5, 5000);
        for (let i = 0; i < 20; i++) {
            s.place(b, 5000 + VIEW_RADIUS + (i % 2 ? 40 : -5), 5000); // in and out of VIEW_RADIUS, never past the margin
            s.snapshot();
        }
        expect(a.events.filter((e) => e.kind === 'enter')).toHaveLength(1);
        expect(a.events.filter((e) => e.kind === 'leave')).toHaveLength(0);
        // But a ship that was out of view must come within VIEW_RADIUS, not just the margin.
        const c = s.join('Cy', 5000 - VIEW_RADIUS - 40, 5000);
        s.snapshot();
        expect(a.events.some((e) => e.kind === 'enter' && e.id === c.id)).toBe(false);
        s.done();
    });

    it('Leave when a ship disconnects', async () => {
        const s = await setup();
        const a = s.join('Ada', 5000, 5000);
        const b = s.join('Bo', 5100, 5000);
        s.snapshot();
        s.leave(b);
        s.snapshot();
        expect(a.events.map((e) => e.kind)).toEqual(['enter', 'snapshot', 'leave', 'snapshot']);
        expect(a.events[2]).toEqual({ kind: 'leave', id: b.id });
        s.done();
    });

    it('follows 6 ships wandering across each other\'s view edges: sequences stay valid and match a brute-force scan', async () => {
        const s = await setup();
        let seed = 42;
        const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
        const guests = Array.from({ length: 6 }, (_, i) => s.join(`G${i}`, 4000 + random() * 2000, 4000 + random() * 2000));
        const inView = new Map<Guest, Set<number>>(guests.map((g) => [g, new Set()]));
        for (let step = 0; step < 300; step++) {
            for (const g of guests) {
                // A random walk of up to 120 per snapshot; the field is 2000 wide so ships keep crossing edges.
                s.place(g, Math.min(GAME_SIZE, Math.max(0, g.ship.x + (random() - 0.5) * 240)), Math.min(GAME_SIZE, Math.max(0, g.ship.y + (random() - 0.5) * 240)));
            }
            s.snapshot();
            for (const g of guests) {
                const want = new Set<number>();
                const have = inView.get(g)!;
                for (const o of guests) {
                    if (o === g) continue;
                    const d = Math.hypot(o.ship.x - g.ship.x, o.ship.y - g.ship.y);
                    // The rule, from outside: in at VIEW_RADIUS, and stays in until VIEW_RADIUS + margin.
                    if (d <= VIEW_RADIUS || (have.has(o.id) && d <= VIEW_RADIUS + VIEW_LEAVE_MARGIN)) want.add(o.id);
                }
                inView.set(g, want);
                const last = snapshots(g).at(-1)!.snap;
                expect(new Set(last.others.map((o) => o.id))).toEqual(want);
            }
        }
        let crossings = 0;
        for (const g of guests) {
            follow(g.events); // asserts the Enter/Leave protocol on every message
            crossings += g.events.filter((e) => e.kind === 'enter').length;
        }
        expect(crossings).toBeGreaterThan(30); // the walk really did cross view edges
        s.done();
    });

    it('snapshot size depends on ships in view, not ships in the world', async () => {
        const s = await setup();
        const a = s.join('Ada', 5000, 5000);
        s.join('Bo', 5100, 5000);
        s.join('Cy', 5000, 5200);
        s.snapshot();
        s.snapshot();
        const before = snapshots(a).at(-1)!;
        expect(before.snap.others).toHaveLength(2);
        expect(before.bytes).toBe(snapshotBytes(2));
        for (let i = 0; i < 40; i++) s.join(`Far${i}`, 500 + (i % 10) * 90, 500 + Math.floor(i / 10) * 90);
        s.snapshot();
        s.snapshot();
        const after = snapshots(a).at(-1)!;
        expect(after.bytes).toBe(before.bytes);
        // Crowded ships do see each other.
        expect(snapshots(s.guests[3]).at(-1)!.snap.others.length).toBe(39);
        s.done();
    });

    it('never gives a new player an id that a connected player has, even across the 0xffff wrap', async () => {
        const s = await setup();
        s.setNextId(0xfffe);
        const first = Array.from({ length: 5 }, (_, i) => s.join(`P${i}`, 100 * i, 100));
        expect(first.map((g) => g.id)).toEqual([0xfffe, 0xffff, 1, 2, 3]);
        // The counter has wrapped around onto ids that are in use (as it will after 65,535 joins).
        s.setNextId(2);
        const next = s.join('Late', 900, 100);
        expect(first.map((g) => g.id)).not.toContain(next.id);
        expect(next.id).toBe(4);
        s.setNextId(0xffff);
        const again = s.join('Later', 1000, 100);
        expect([...first, next].map((g) => g.id)).not.toContain(again.id);
        // Everyone is in range of everyone: each snapshot has distinct ids and one Enter per ship.
        s.snapshot();
        for (const g of s.guests) {
            const snap = snapshots(g).at(-1)!.snap;
            const ids = snap.others.map((o) => o.id);
            expect(new Set(ids).size).toBe(ids.length);
            expect(ids).toHaveLength(s.guests.length - 1);
            follow(g.events);
        }
        s.done();
    });
});
