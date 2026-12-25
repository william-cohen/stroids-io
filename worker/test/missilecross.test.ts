/**
 * A ship crossing the missile's path takes it (from #90's attack): a known limit, and how far it goes.
 * The crosser is never within MISSILE_CONTEST_RANGE (150) of the path in a snapshot the victim hears
 * of in time, but flies across it and takes the missile a few ticks before it would reach the victim.
 * The victim may then draw a death the server never has. What we accept: at most one, taken back
 * cleanly on the server's word within the client's lead, and none from a ship crossing 120 ahead.
 * A ship parked on the line (missilenet's third-ship test) is contested at once and draws none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_THRUST, createShip, type MissileState, type ShipState } from '@stroids/shared';
import type { Missiles } from '../src/Missiles';
import { startSim } from './netsim';
import { scoreShown, watchShown } from './shownDeaths';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number }
interface Inside { players: Map<WebSocket, WP>; missiles: Missiles<WP>; tick: number; addBot(name: string, drive: (t: number) => number, at?: { x: number; y: number }): WP }

/**
 * Victim parked at (5000, 5000); missile from (4400, 5000) flying +x. The crosser crosses the line at
 * x = 5000 - ahead, flying -y at `speed` a tick, timed to be on the line when the missile is.
 */
async function cross(lagMs: number, jitterMs: number, ahead: number, speed: number, netSeed: number) {
    const sim = await startSim({ asteroids: 0 });
    const v = sim.join({ lagMs, jitterMs, seed: netSeed });
    const drawn = watchShown(v);
    await sim.run(3000);
    v.bits = INPUT_THRUST;
    await sim.run(1500);
    v.bits = 0;
    await sim.run(1500);
    sim.place(v, 5000, 5000);
    await sim.run(2000);
    const w = sim.world as unknown as Inside;
    const vp = [...w.players.values()][0];
    const c = w.addBot('crosser', () => 0, { x: 2000, y: 2000 });
    c.ship.shielded = false;
    const launcher: WP = { id: 65000, ship: createShip(4400, 5000), visible: new Set(), lastBits: 0 };
    const xc = 5000 - ahead;
    let m: MissileState | undefined;
    let nc = 0;
    const step = w.missiles.step.bind(w.missiles);
    w.missiles.step = (players, t, send) => {
        if (m) {
            const n = t - m.born; // flight ticks the missile will have flown after this step
            c.ship.x = Math.fround(xc);
            c.ship.y = Math.fround(5000 + speed * (nc - n));
            c.ship.vx = 0;
            c.ship.vy = -speed;
        }
        step(players, t, send);
    };
    const from = sim.stats().tick;
    m = w.missiles.launch(launcher, vp, w.tick);
    // Missile x after n ticks of flight: 4430 + 14n. On the crossing line at nc.
    nc = Math.round((xc - m.x) / 14);
    await sim.run(4000);
    const s = scoreShown(v, drawn, from, v.session.latest!.tick);
    const end = v.session.latest!;
    return {
        lagMs, ahead, speed, netSeed, crosserTookIt: !c.ship.alive, server: s.server, shown: s.shown, takenBack: s.takenBack, phantom: s.phantom,
        // At the end: drawn alive, and the prediction at the last snapshot's tick as the server has it.
        aliveAtEnd: v.session.predictor.state.alive && end.you.alive,
        // The longest a wrong death stayed drawn, in ticks.
        undoTicks: Math.max(0, ...drawn.takenBack.filter((b) => b.tick > from).map((b) => b.tick - b.shownAt)),
        lead: Math.max(0, ...drawn.shown.filter((x) => x.tick > from).map((x) => x.lead)),
        sameAtEnd: (v.session.predictor as unknown as { frame(t: number): { state: ShipState } | undefined }).frame(end.tick)?.state.alive === end.you.alive,
    };
}

/** At most one wrong death, taken back within the client's lead, and drawn alive as the server has us after. */
function undoneCleanly(r: Awaited<ReturnType<typeof cross>>): void {
    expect(r.crosserTookIt).toBe(true);
    expect(r.server).toBe(0);
    expect(r.shown).toBeLessThanOrEqual(1);
    expect(r.takenBack).toBe(r.shown);
    expect(r.undoTicks).toBeLessThanOrEqual(r.lead);
    expect(r.aliveAtEnd).toBe(true);
    expect(r.sameAtEnd).toBe(true);
}

describe("a ship crossing the missile's path takes it", () => {
    const cases: Array<[number, number, number, number]> = [];
    for (const [lag, jit] of [[100, 20], [200, 30], [300, 60]]) for (const ahead of [40, 60, 90, 120]) for (const speed of [17, 23]) cases.push([lag, jit, ahead, speed]);
    it.for(cases)('at %i/%i ms, crossing %i ahead of the victim at %i a tick: a wrong death at most, undone within the lead', { timeout: 60_000 }, async ([lag, jit, ahead, speed]) => {
        for (const netSeed of [1, 2, 3]) {
            const r = await cross(lag, jit, ahead, speed, netSeed);
            if (process.env.CROSS_LOG) process.stdout.write(`CROSS ${JSON.stringify(r)}\n`);
            undoneCleanly(r);
            if (ahead >= 120) expect(r.shown).toBe(0);
        }
    });

    // 80 a tick, over three times top speed: never near the path in a snapshot we hear of in time, so
    // our death is predicted and drawn every time, and then the crosser takes the missile.
    it.for([[100, 20], [200, 30], [300, 60]] as Array<[number, number]>)('at %i/%i ms, a crosser no real ship could be (80 a tick): undone within the lead', { timeout: 60_000 }, async ([lag, jit]) => {
        for (const netSeed of [1, 2, 3]) {
            const r = await cross(lag, jit, 40, 80, netSeed);
            if (process.env.CROSS_LOG) process.stdout.write(`CROSS ${JSON.stringify(r)}\n`);
            undoneCleanly(r);
            expect(r.shown).toBe(1);
        }
    });
});
