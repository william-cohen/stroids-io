/**
 * Picking up drops over the simulated network (#77): real World, real client Sessions, a fake link
 * with lag and jitter. What these prove is the netcode: that an upgrade that changes flight (thrusters)
 * lands on the same tick on both sides, so prediction never corrects it, and that who gets a drop is
 * decided in sim ticks, not by who has the better line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DropKind, INPUT_THRUST, PICKUP_RADIUS, TELEGRAPH_TICKS,
    type Drop, type ShipState,
} from '@stroids/shared';
import type { Drops } from '../src/Drops';
import { startSim, type NetOptions, type SimClient } from './netsim';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface WP { id: number; ship: ShipState; visible: Set<WP>; lastBits: number; ws: WebSocket }
interface Inside {
    players: Map<WebSocket, WP>;
    drops: Drops<WP>;
    tick: number;
    trySendTo: (p: WP, msg: ArrayBuffer) => void;
}

const inside = (world: unknown): Inside => world as Inside;
const serverShip = (world: unknown, c: SimClient): ShipState => inside(world).players.get(c.ws)!.ship;

/** A drop that opens `ahead` ticks from now, as a rock's does when its bolt is decided. */
function dropAt(world: unknown, kind: DropKind, x: number, y: number, ahead = TELEGRAPH_TICKS): Drop {
    const w = inside(world);
    return w.drops.make(kind, x, y, w.tick + ahead, w.players, w.trySendTo);
}

/** Put a ship on the server at (x, y) flying at `v` units a tick along `angle` (binary units), as if it had been for a while. */
function fly(world: unknown, c: SimClient, x: number, y: number, angle: number, v: number): void {
    const s = serverShip(world, c);
    const a = (angle * 2 * Math.PI) / 4096;
    s.x = Math.fround(x); s.y = Math.fround(y); s.angle = angle;
    s.vx = Math.fround(v * Math.cos(a)); s.vy = Math.fround(v * Math.sin(a));
}

const NETS: NetOptions[] = [
    { lagMs: 0, jitterMs: 0 },
    { lagMs: 100, jitterMs: 20 },
    { lagMs: 200, jitterMs: 30 },
    { lagMs: 300, jitterMs: 60 },
];

/** A ship at full speed flies through a thrusters drop; the numbers for that. */
async function throughThrusters(net: NetOptions, simOpts: { seed?: number } = {}) {
    const sim = await startSim({ asteroids: 0, seed: simOpts.seed });
    const c = sim.join({ ...net, seed: 5 });
    c.bits = INPUT_THRUST;
    await sim.run(2500);
    // 1100 units short of the drop, already at the speed thrust 30 and drag 1.75 settle at.
    fly(sim.world, c, 3300, 5000, 0, 17.14);
    await sim.run(1500);
    c.errors.length = 0;
    const heard: Array<{ landTick: number; predicted: number }> = [];
    const onEffect = c.session.onEffect.bind(c.session);
    c.session.onEffect = (e) => {
        heard.push({ landTick: e.tick, predicted: c.session.clock.tick });
        onEffect(e);
    };
    const mis0 = c.session.predictor.lifeMispredictions;
    const cor0 = c.session.predictor.corrections;
    // The jump the player would have seen: the largest render offset a correction left.
    let jump = 0;
    const watch = setInterval(() => { jump = Math.max(jump, c.session.predictor.offsetSize()); }, 5);
    const speedBefore = Math.hypot(serverShip(sim.world, c).vx, serverShip(sim.world, c).vy);
    dropAt(sim.world, DropKind.Thrusters, 4500, 5000);
    await sim.run(4000);
    clearInterval(watch);
    const ship = serverShip(sim.world, c);
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`,
        serverThrusters: ship.thrusters,
        clientThrusters: c.session.predictor.state.thrusters,
        speedBefore: +speedBefore.toFixed(2),
        speedAfter: +Math.hypot(ship.vx, ship.vy).toFixed(2),
        maxError: +Math.max(0, ...c.errors).toFixed(4),
        lateReplays: c.session.predictor.lateReplays,
        lifeMispredictions: c.session.predictor.lifeMispredictions - mis0,
        corrections: c.session.predictor.corrections - cor0,
        jumpUnits: +jump.toFixed(2),
        /** Ticks to spare: the tick the upgrade lands on, minus the client's own tick when it heard. */
        slackTicks: heard.map((h) => +(h.landTick - h.predicted).toFixed(1)),
    };
}

describe('thrusters picked up at full speed stay predicted', () => {
    it.for(NETS)('at $lagMs ms lag and $jitterMs ms jitter: no correction, no replay', { timeout: 120_000 }, async (net) => {
        const r = await throughThrusters(net);
        console.log(JSON.stringify(r));
        expect(r.serverThrusters).toBe(1);
        expect(r.clientThrusters).toBe(1);
        // Thrust is +12%, so the terminal speed is, and the ship did speed up.
        expect(r.speedAfter / r.speedBefore).toBeGreaterThan(1.1);
        expect(r.maxError).toBe(0);
        expect(r.lateReplays).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.corrections).toBe(0);
        expect(r.jumpUnits).toBe(0);
        // The Effect came with ticks to spare, more at less lag.
        expect(r.slackTicks).toHaveLength(1);
        expect(r.slackTicks[0]).toBeGreaterThan(0);
    });

    it('red: a client that ignores the Effect is corrected by the snapshot, and by far more than rounding', { timeout: 120_000 }, async () => {
        const sim = await startSim({ asteroids: 0 });
        const c = sim.join({ lagMs: 200, jitterMs: 30, seed: 5 });
        c.session.onEffect = () => {};
        c.bits = INPUT_THRUST;
        await sim.run(2500);
        fly(sim.world, c, 3300, 5000, 0, 17.14);
        await sim.run(1500);
        c.errors.length = 0;
        const cor0 = c.session.predictor.corrections;
        const mis0 = c.session.predictor.lifeMispredictions;
        let jump = 0;
        const watch = setInterval(() => { jump = Math.max(jump, c.session.predictor.offsetSize()); }, 5);
        dropAt(sim.world, DropKind.Thrusters, 4500, 5000);
        await sim.run(4000);
        clearInterval(watch);
        expect(serverShip(sim.world, c).thrusters).toBe(1);
        expect(c.session.predictor.state.thrusters).toBe(1);
        // It learned from a snapshot, a round trip late: a correction, and the ship jumps by the thrust it missed.
        console.log('red', JSON.stringify({ corrections: c.session.predictor.corrections - cor0, jump: +jump.toFixed(2) }));
        expect(c.session.predictor.corrections - cor0).toBeGreaterThan(0);
        expect(c.session.predictor.lifeMispredictions - mis0).toBeGreaterThan(0);
        expect(jump).toBeGreaterThan(1);
    });

    it('past the telegraph (400 ms lag, 60 jitter) it is a late replay of a tick or two: a correction too small to see', { timeout: 120_000 }, async () => {
        const worst = { replays: 0, error: 0 };
        for (const seed of [1, 2, 3]) {
            const r = await throughThrusters({ lagMs: 400, jitterMs: 60 }, { seed: 0x5eed + seed });
            console.log(JSON.stringify(r));
            expect(r.serverThrusters).toBe(1);
            expect(r.clientThrusters).toBe(1);
            worst.replays = Math.max(worst.replays, r.lateReplays);
            worst.error = Math.max(worst.error, r.maxError);
        }
        console.log('400/60 worst', JSON.stringify(worst));
        // If an Effect is late, the replay lands the upgrade on its own tick and the error stays under a unit.
        expect(worst.error).toBeLessThan(1);
    });
});

/**
 * Two ships fly at one drop head on, already at full speed, so both are in the same sim tick when
 * they start: the contest is purely in ticks. `lagged` is the one on the bad line.
 */
async function race(opts: { laggedNearer: boolean; offset: number; lag: NetOptions; both?: boolean }) {
    const sim = await startSim({ asteroids: 0 });
    const a = sim.join({ lagMs: 0, jitterMs: 0, seed: 1 });
    const b = sim.join({ ...opts.lag, seed: 2 });
    // a is the one with no lag unless `laggedNearer` puts b nearer; either way the nearer is `near`.
    a.bits = INPUT_THRUST;
    b.bits = INPUT_THRUST;
    await sim.run(2500);
    const x0 = 5000;
    const d = 1100;
    const [dA, dB] = opts.laggedNearer ? [d + opts.offset, d] : [d, d + opts.offset];
    fly(sim.world, a, x0 - dA, 5000, 0, 17.14);
    fly(sim.world, b, x0 + dB, 5000, 2048, 17.14);
    await sim.run(1500);
    // Wall-clock record of what the lagged client sees of itself and of the claim.
    const seen = { inReachTick: NaN, inReachAt: NaN, heardAt: NaN, heardAtTick: NaN, claimTick: NaN, rivalFromDrop: NaN, ownFromDrop: NaN };
    const drop = dropAt(sim.world, DropKind.Laser, x0, 5000);
    const watch = setInterval(() => {
        const st = b.session.predictor.state;
        if (Number.isNaN(seen.inReachAt) && Math.hypot(st.x - drop.x, st.y - drop.y) <= PICKUP_RADIUS) {
            seen.inReachAt = Date.now();
            seen.inReachTick = b.session.predictor.tick;
        }
    }, 5);
    const heard = b.session.onDropTaken.bind(b.session);
    b.session.onDropTaken = (t) => {
        seen.heardAt = Date.now();
        seen.heardAtTick = b.session.clock.tick;
        seen.claimTick = t.tick;
        const rival = b.session.interp.get(1)?.pose;
        const st = b.session.predictor.state;
        seen.ownFromDrop = Math.hypot(st.x - drop.x, st.y - drop.y);
        if (rival) seen.rivalFromDrop = Math.hypot(rival.x - drop.x, rival.y - drop.y);
        heard(t);
    };
    await sim.run(4000);
    clearInterval(watch);
    const winner = serverShip(sim.world, a).lasers === 2 ? 1 : serverShip(sim.world, b).lasers === 2 ? 2 : 0;
    return { winner, seen, a, b, sim };
}

describe('who gets a drop does not depend on the line', () => {
    const LAGS: NetOptions[] = [{ lagMs: 0, jitterMs: 0 }, { lagMs: 200, jitterMs: 30 }, { lagMs: 300, jitterMs: 60 }];
    it.for(LAGS)('head on at $lagMs ms lag: the ship that is 2 ticks nearer wins, whichever of the two has the lag', { timeout: 120_000 }, async (lag) => {
        // 17 units a tick: 34 units is two ticks.
        const lagged = await race({ laggedNearer: true, offset: 34, lag });
        expect(lagged.winner, 'the lagged ship is nearer').toBe(2);
        const other = await race({ laggedNearer: false, offset: 34, lag });
        expect(other.winner, 'the other ship is nearer').toBe(1);
        // And exactly one of them has it: one upgrade, never two.
        for (const r of [lagged, other]) expect(serverShip(r.sim.world, r.a).lasers + serverShip(r.sim.world, r.b).lasers).toBe(3);
    });

    it('as near on the same tick it is the lower id, whoever has the lag', { timeout: 60_000 }, async () => {
        const r = await race({ laggedNearer: true, offset: 0, lag: { lagMs: 200, jitterMs: 30 } });
        expect(r.winner).toBe(1);
    });

    it('what the lagged ship sees: itself on the drop a round trip before it hears who got it (numbers)', { timeout: 120_000 }, async () => {
        const rows: unknown[] = [];
        for (const lag of LAGS) {
            // The lagged ship is a tick and a half nearer, so it wins; then a tick and a half farther, so it loses.
            for (const [label, laggedNearer] of [['wins', true], ['loses', false]] as const) {
                const r = await race({ laggedNearer, offset: 25, lag });
                const { seen } = r;
                rows.push({
                    lag: `${lag.lagMs}/${lag.jitterMs}`, label, winner: r.winner,
                    claimTick: seen.claimTick,
                    /** Ticks and ms our own predicted ship was in reach before we heard the claim. */
                    onItBeforeToldTicks: +(seen.heardAtTick - seen.inReachTick).toFixed(1),
                    onItBeforeToldMs: seen.heardAt - seen.inReachAt,
                    ownFromDropWhenToldUnits: +seen.ownFromDrop.toFixed(0),
                    rivalDrawnFromDropWhenToldUnits: +seen.rivalFromDrop.toFixed(0),
                });
                expect(r.winner).toBe(laggedNearer ? 2 : 1);
            }
        }
        console.log(JSON.stringify(rows, null, 1));
    });
});

describe('what a late joiner is told', () => {
    it('gets the drops about: the open ones and those still to open, and not those taken', { timeout: 60_000 }, async () => {
        const sim = await startSim({ asteroids: 0 });
        const early = sim.join({ lagMs: 100, jitterMs: 20, seed: 1 });
        await sim.run(2000);
        const w = inside(sim.world);
        const open = dropAt(sim.world, DropKind.Points, 2000, 2000, 0);
        const later = dropAt(sim.world, DropKind.Laser, 3000, 3000, 60);
        const taken = dropAt(sim.world, DropKind.Thrusters, 4000, 4000, 0);
        fly(sim.world, early, taken.x, taken.y, 0, 0);
        early.bits = 0;
        await sim.run(500);
        expect(w.drops.list.map((d) => d.id).sort()).toEqual([open.id, later.id].sort());
        const late = sim.join({ lagMs: 200, jitterMs: 30, seed: 2 });
        await sim.run(1500);
        expect([...late.session.drops.keys()].sort()).toEqual([open.id, later.id].sort());
        expect([...early.session.drops.keys()].sort()).toEqual([open.id, later.id].sort());
    });
});

describe('a melee over drops: claims, deaths and upgrades mixed (real World, real clients)', () => {
    /** Fight like fight.test.ts's brain, but head for an open drop within reach first. */
    function brain(c: SimClient, world: unknown) {
        const w = world as Inside;
        return setInterval(() => {
            const me = c.session.predictor.state;
            if (!c.session.predictor.started || !me.alive) { c.bits = 0; return; }
            const tick = c.session.predictor.tick;
            let goal: { x: number; y: number } | undefined;
            let goalD = 1000;
            for (const d of c.session.drops.values()) {
                const dd = Math.hypot(d.x - me.x, d.y - me.y);
                if (tick + 20 >= d.openTick && dd < goalD) { goal = d; goalD = dd; }
            }
            let fire = 0;
            if (!goal) {
                let bestD = Infinity;
                for (const p of w.players.values()) {
                    if (p.ws === c.ws || !p.ship.alive) continue;
                    const d = Math.hypot(p.ship.x - me.x, p.ship.y - me.y);
                    if (d < bestD) { bestD = d; goal = p.ship; goalD = d; }
                }
                fire = 8; // INPUT_FIRE_LASER
            }
            if (!goal) { c.bits = INPUT_THRUST; return; }
            const want = Math.round((Math.atan2(goal.y - me.y, goal.x - me.x) * 4096) / (2 * Math.PI));
            let off = (want - me.angle) % 4096;
            if (off > 2048) off -= 4096;
            if (off < -2048) off += 4096;
            const turn = off > 30 ? 4 : off < -30 ? 2 : 0;
            const thrust = (goalD > (fire ? 550 : 0) && Math.abs(off) < 300) || Math.hypot(me.vx, me.vy) < 1 ? INPUT_THRUST : 0;
            c.bits = turn | thrust | fire;
        }, 50);
    }

    it.for(NETS)('at $lagMs ms lag and $jitterMs ms jitter every death is still predicted, with upgrades landing all the time', { timeout: 180_000 }, async (net) => {
        const sim = await startSim();
        const cs = Array.from({ length: 6 }, (_, i) => sim.join({ ...net, seed: 10 + i }));
        cs.forEach((c, i) => setTimeout(() => sim.place(c, 5000 + 300 * Math.cos(i), 5000 + 300 * Math.sin(i)), 1000));
        await sim.run(1500);
        const brains = cs.map((c) => brain(c, sim.world));
        // A drop of a random kind near the middle every 2 s, as the rocks and kills of a real fight would leave.
        let n = 0;
        const kinds = [DropKind.Laser, DropKind.Thrusters, DropKind.Points, DropKind.Laser, DropKind.Thrusters];
        const feed = setInterval(() => {
            n++;
            dropAt(sim.world, kinds[n % kinds.length], 5000 + 900 * Math.cos(n * 2.4), 5000 + 900 * Math.sin(n * 2.4));
        }, 2000);
        await sim.run(3500);
        const from = sim.stats().tick;
        const mis0 = cs.map((c) => c.session.predictor.lifeMispredictions);
        const cor0 = cs.map((c) => c.session.predictor.corrections);
        for (const c of cs) c.errors.length = 0;
        await sim.run(60_000);
        clearInterval(feed);
        brains.forEach(clearInterval);
        await sim.run(1000);
        const w = inside(sim.world);
        const server = cs.reduce((a, c) => a + new Set(c.session.serverDeaths.filter((t) => t > from)).size, 0);
        const missed = cs.reduce((a, c) => {
            const p = new Set(c.session.predictor.predictedDeaths);
            const h = new Set(c.session.predictor.heldDeaths);
            const l = new Set(c.session.predictor.lateDeaths);
            return a + [...new Set(c.session.serverDeaths.filter((t) => t > from))].filter((t) => !p.has(t) && !h.has(t) && !l.has(t)).length;
        }, 0);
        const r = {
            net: `lag ${net.lagMs} jitter ${net.jitterMs}`, dropsMade: n, taken: w.drops.stats.taken, expired: w.drops.stats.expired, fromKills: w.drops.stats.fromKills,
            serverDeaths: server, missed,
            lifeMispredictions: cs.reduce((a, c, i) => a + c.session.predictor.lifeMispredictions - mis0[i], 0),
            corrections: cs.reduce((a, c, i) => a + c.session.predictor.corrections - cor0[i], 0),
            maxError: +Math.max(0, ...cs.flatMap((c) => c.errors)).toFixed(3),
            lateReplays: cs.reduce((a, c) => a + c.session.predictor.lateReplays, 0),
        };
        console.log(JSON.stringify(r));
        expect(r.taken).toBeGreaterThan(10);
        expect(r.serverDeaths).toBeGreaterThan(5);
        expect(r.missed).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
        expect(r.maxError).toBe(0);
        expect(r.lateReplays).toBe(0);
    });
});
