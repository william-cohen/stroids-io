/**
 * Renaming without leaving (#109): the real World, real client Sessions over the simulated network.
 * A Rename keeps the ship (its score, upgrades and place), tells everyone who has it in view (Renamed) and,
 * for a ship in the top 3, everyone (Top again), and ships that come into view later get the new name in
 * their Enter. It is a message like any other as far as the flood limits go, and costs more of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    INPUT_THRUST, MsgType, asteroidsNear, decodeRenamed, encodeHello, encodeRename, messageType, rockTaken, type NearIndex,
} from '@stroids/shared';
import { MSG_BURST, RENAME_COST } from '../src/World';
import { startSim, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

interface Srv { id: number; name: string; ship: { x: number; y: number; alive: boolean; lasers: number; thrusters: number; score: number } }
interface Inside { players: Map<WebSocket, Srv>; lives: { index: NearIndex; top: Srv[] }; tick: number }

const NET = { lagMs: 100, jitterMs: 20 };

/** `n` people in a row 200 apart and 1000 from the world's edge (all in each other's view), after a short settle. */
async function room(names: string[], opts: { asteroids?: number } = {}) {
    const sim = await startSim({ asteroids: opts.asteroids ?? 0 });
    const w = sim.world as unknown as Inside;
    const clients = names.map((name, i) => sim.join({ ...NET, seed: 11 + i }, name));
    await sim.run(1500);
    clients.forEach((c, i) => sim.place(c, 5000 + i * 200, 5000));
    await sim.run(1500);
    const srv = (c: SimClient) => w.players.get(c.ws)!;
    return { sim, w, clients, srv };
}

const nameOn = (viewer: SimClient, of: SimClient) => viewer.session.interp.get(of.session.welcome!.you)?.name;

describe('a rename', () => {
    it('shows on the other ship and in the top 3 for everyone, keeping score and upgrades, with no correction to anyone', async () => {
        const { sim, w, clients: [a, b, far], srv } = await room(['Ada', 'Bo', 'Far']);
        sim.place(far, 9000, 9000);
        await sim.run(1500);
        expect(nameOn(a, b)).toBe('Bo');
        expect(nameOn(far, b)).toBeUndefined(); // out of view
        // Bo is ranked and armed.
        srv(b).ship.score = 400; srv(b).ship.lasers = 3; srv(b).ship.thrusters = 2;
        await sim.run(1500);
        expect(a.session.topNow().map((r) => r.name)).toContain('Bo');
        expect(far.session.topNow().map((r) => r.name)).toContain('Bo');
        const before = [a, b, far].map((c) => c.session.predictor.corrections);

        sim.rename(b, 'Bo Peep');
        await sim.run(1500);

        expect(srv(b).name).toBe('Bo Peep');
        expect(nameOn(a, b)).toBe('Bo Peep'); // the tag
        expect(a.session.topNow().find((r) => r.id === b.session.welcome!.you)?.name).toBe('Bo Peep'); // the top 3
        expect(far.session.topNow().find((r) => r.id === b.session.welcome!.you)?.name).toBe('Bo Peep'); // out of view, told by Top
        expect(srv(b).ship).toMatchObject({ score: expect.any(Number), lasers: 3, thrusters: 2, alive: true });
        expect(srv(b).ship.score).toBeGreaterThanOrEqual(400);
        expect([a, b, far].map((c) => c.session.predictor.corrections)).toEqual(before);
        expect(Math.max(...a.errors.slice(-20), ...b.errors.slice(-20))).toBe(0);
        expect(sim.stats().renames).toBe(1);
        expect(w.players.size).toBe(3);
    });

    it('is what a ship that comes into view later is introduced as', async () => {
        const { sim, clients: [a, b, late] } = await room(['Ada', 'Bo', 'Late']);
        sim.place(late, 9000, 9000);
        await sim.run(1500);
        expect(nameOn(late, b)).toBeUndefined();
        sim.rename(b, 'Bo Peep');
        await sim.run(500);
        sim.place(late, 5300, 5000);
        await sim.run(2000);
        expect(nameOn(late, b)).toBe('Bo Peep');
        expect(nameOn(a, b)).toBe('Bo Peep');
    });

    it('cleans the name as a Hello does: no [bot] or [ace], no control characters, empty is Anonymous, 16 characters', async () => {
        const { sim, clients: [a, b] } = await room(['Ada', 'Bo']);
        for (const [sent, shown] of [
            ['[bot] Vega', 'Vega'], ['[ace] [BOT] Orion', 'Orion'], ['\u202Ex\u0007y', 'xy'], ['   ', 'Anonymous'],
            ['🚀'.repeat(30), '🚀'.repeat(16)], ['Ünïcödé 名前', 'Ünïcödé 名前'],
        ]) {
            sim.rename(b, sent);
            await sim.run(1000); // slower than the flood budget refills
            expect(nameOn(a, b), sent).toBe(shown);
        }
    });

    it('is not sent when the name did not change', async () => {
        const { sim, clients: [, b] } = await room(['Ada', 'Bo']);
        sim.rename(b, 'Bo');
        sim.rename(b, ' Bo ');
        await sim.run(500);
        expect(sim.stats().renames).toBe(0);
    });

    it('works on a ship that is dead, and just as it dies', async () => {
        const { sim, w, clients: [a, b], srv } = await room(['Ada', 'Bo'], { asteroids: 400 });
        // A ship is safe from rocks until its first thrust and 1 s after: fly a little, then meet a rock.
        b.bits = INPUT_THRUST;
        await sim.run(2500);
        b.bits = 0;
        sim.place(a, srv(b).ship.x + 150, srv(b).ship.y); // Ada is by Bo to see it
        await sim.run(1500);
        const t = w.tick + 1, rocks: { x: number; y: number }[] = [];
        asteroidsNear(w.lives.index, t, srv(b).ship.x, srv(b).ship.y, 900, (i, x, y) => { if (!rockTaken(w.lives.index.field, i, t)) rocks.push({ x, y }); });
        expect(rocks.length).toBeGreaterThan(0);
        sim.place(b, rocks[0].x, rocks[0].y);
        sim.rename(b, 'Bo Dying'); // the same tick it dies (the uplink takes about 50 ms)
        await sim.run(100);
        expect(srv(b).ship.alive).toBe(false);
        expect(srv(b).name).toBe('Bo Dying');
        sim.rename(b, 'Bo Ghost'); // while dead
        await sim.run(1200);
        expect(srv(b).name).toBe('Bo Ghost');
        expect(nameOn(a, b)).toBe('Bo Ghost');
        await sim.run(4000); // and it respawns as itself
        expect(srv(b).ship.alive).toBe(true);
        expect(nameOn(a, b)).toBe('Bo Ghost');
    });
});

describe('the flood limits', () => {
    /** A bare socket that has said Hello. */
    function person(sim: Awaited<ReturnType<typeof startSim>>) {
        const s = sim.rawSocket();
        s.send(encodeHello('Flood'));
        return s;
    }
    const told = (s: { received: ArrayBuffer[] }) => s.received.filter((m) => messageType(m) === MsgType.Renamed).map((m) => decodeRenamed(m)!.name);

    it('a Rename costs RENAME_COST messages: the burst lets MSG_BURST / RENAME_COST through at once, the rest are dropped', async () => {
        const sim = await startSim({ asteroids: 0 });
        const watcher = person(sim), flood = person(sim);
        await sim.run(100);
        // Same place, so the watcher has the flooder in view.
        const n = 30;
        for (let i = 0; i < n; i++) flood.send(encodeRename(`Name ${i}`));
        await sim.run(100);
        const allowed = Math.floor(MSG_BURST / RENAME_COST);
        expect(sim.stats().renames).toBeGreaterThanOrEqual(allowed - 1);
        expect(sim.stats().renames).toBeLessThanOrEqual(allowed + 1);
        expect(sim.stats().droppedRate).toBe(n - sim.stats().renames);
        expect(flood.closed).toBeUndefined(); // 24 strikes: not yet a flood
        expect(told(watcher).length).toBeLessThanOrEqual(allowed + 1);
    });

    it('sixty over-budget renames in a second close the socket as a flood, like any other message', async () => {
        const sim = await startSim({ asteroids: 0 });
        const flood = person(sim);
        for (let i = 0; i < 200; i++) flood.send(encodeRename(`Name ${i}`));
        expect(flood.closed).toEqual({ code: 1008, reason: 'flood' });
    });

    it('a Rename before Hello closes the socket, as anything but a Hello does', async () => {
        const sim = await startSim({ asteroids: 0 });
        const s = sim.rawSocket();
        s.send(encodeRename('Sneaky'));
        expect(s.closed?.reason).toBe('hello first');
    });
});
