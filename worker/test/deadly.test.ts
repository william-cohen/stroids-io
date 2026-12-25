import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_THRUST, MsgType, RESPAWN_TICKS, SHIELD_LINGER_TICKS, SHIP_RADIUS, TICK_MS, asteroidAt, decodeSnapshot, decodeTop, encodeHello, encodeInput, makeField, messageType } from '@stroids/shared';
import { DEFAULT_WORLD_SEED, WORLD_FROM_ENV, startSim, type NetOptions } from './netsim';
import { SILENT_MS } from '../../client/src/net/Session';
import { CLOSE_POLICY, FLOOD_STRIKES, MAX_CATCH_UP, MSG_BURST, STALL_FREE_SPARE } from '../src/World';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

/** Players wander through the real field for `seconds`; count deaths predicted vs the server's. */
async function crowd(net: NetOptions, players: number, seconds: number) {
    const sim = await startSim();
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i }));
    cs.forEach((c, i) => sim.wander(c, 100 + i));
    await sim.run(seconds * 1000);
    let server = 0;
    let predicted = 0;
    let missed = 0;
    let phantom = 0;
    let held = 0;
    let lifeMispredictions = 0;
    for (const c of cs) {
        // Only deaths the server has had time to report.
        const last = c.session.latest!.tick;
        const s = new Set(c.session.serverDeaths.filter((t) => t <= last));
        const p = new Set(c.session.predictor.predictedDeaths.filter((t) => t <= last));
        const h = new Set(c.session.predictor.heldDeaths);
        server += s.size;
        predicted += p.size;
        // Held back (inputs late or the server silent) and shown when the server said: late, not missed.
        for (const t of s) if (!p.has(t)) h.has(t) ? held++ : missed++;
        for (const t of p) if (!s.has(t)) phantom++;
        lifeMispredictions += c.session.predictor.lifeMispredictions;
    }
    const st = sim.stats();
    return {
        net: `lag ${net.lagMs} jitter ${net.jitterMs}`, players, seconds,
        serverDeaths: server, predictedDeaths: predicted, held, missed, phantom, lifeMispredictions,
        respawns: st.respawns, droppedLate: st.droppedLate, cs, sim,
    };
}

/**
 * Players who join, wait a random 3 to 23 s (reading the how-to-play card), then wander.
 * Counts deaths (against the tick of each one's first thrust) and mispredictions.
 */
async function readers(net: NetOptions, players: number, seconds: number) {
    const sim = await startSim();
    const cs = Array.from({ length: players }, (_, i) => sim.join({ ...net, seed: 10 + i }));
    const firstTick: number[] = [];
    cs.forEach((c, i) => {
        // Spread over 3 to 23 s: a player reads the card first, and by then the clock has settled. (A thrust
        // inside the first second or two can reach the server after its tick: the server drops it, starts the
        // linger a tick after the client, and one life misprediction is counted. The test below covers that.)
        const wait = ((i * 7919) % 20_000) + 3000;
        setTimeout(() => {
            sim.wander(c, 300 + i);
            // The shield waits for the first thrust: note the tick it is first held (wandering may turn first).
            const watch = setInterval(() => {
                if (!(c.bits & INPUT_THRUST)) return;
                firstTick[i] = Math.floor(c.session.clock.currentTick());
                clearInterval(watch);
            }, 10);
        }, wait);
    });
    await sim.run(seconds * 1000);
    let deaths = 0;
    let early = 0;
    let missed = 0;
    let phantom = 0;
    let lifeMispredictions = 0;
    cs.forEach((c, i) => {
        const last = c.session.latest!.tick;
        const s = new Set(c.session.serverDeaths.filter((t) => t <= last));
        const p = new Set(c.session.predictor.predictedDeaths.filter((t) => t <= last));
        const h = new Set(c.session.predictor.heldDeaths);
        deaths += s.size;
        // A death before the first thrust, or within the 1 s linger after it (a tick of slack for the rounding above).
        for (const t of s) if (firstTick[i] === undefined || t < firstTick[i] + SHIELD_LINGER_TICKS - 2) early++;
        for (const t of s) if (!p.has(t)) h.has(t) ? 0 : missed++;
        for (const t of p) if (!s.has(t)) phantom++;
        lifeMispredictions += c.session.predictor.lifeMispredictions;
    });
    return { net: `lag ${net.lagMs} jitter ${net.jitterMs}`, players, seconds, deaths, early, missed, phantom, lifeMispredictions };
}

describe('players who wait before their first key (the how-to-play card)', () => {
    it.each([
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 260, jitterMs: 40 },
        { lagMs: 400, jitterMs: 60 },
    ])('are never hit before or within 1 s of it, and the shield ends on the server\'s tick at $lagMs ms lag', async (net) => {
        const r = await readers(net, 8, 60);
        console.log(JSON.stringify(r));
        expect(r.early).toBe(0);
        expect(r.missed + r.phantom).toBe(0);
        expect(r.lifeMispredictions).toBe(0);
    }, 60_000);
});

describe('life mispredictions come from the first moments after joining, and only then', () => {
    it.each([
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 400, jitterMs: 60 },
    ])('thrusting from the first frame at $lagMs ms lag: the shield or linger never mispredicts after the first 3 s', async (net) => {
        const sim = await startSim();
        const cs = Array.from({ length: 4 }, (_, i) => sim.join({ ...net, seed: 10 + i }));
        cs.forEach((c) => { c.bits = INPUT_THRUST; });
        await sim.run(3000);
        const settled = cs.map((c) => c.session.predictor.lifeMispredictions);
        // The first inputs used to be stamped for ticks the server had already run, and dropped as late (#64); now they are not.
        expect(sim.stats().droppedLate).toBe(0);
        cs.forEach((c, i) => sim.wander(c, 500 + i));
        await sim.run(60_000);
        expect(cs.map((c) => c.session.predictor.lifeMispredictions)).toEqual(settled);
    }, 60_000);
});

describe('deaths over a simulated network (real World, real client Sessions)', () => {
    it.for([
        { lagMs: 200, jitterMs: 30 },
        { lagMs: 260, jitterMs: 40 }, // the production RTT measured from Australia
        { lagMs: 400, jitterMs: 60 },
        { lagMs: 200, jitterMs: 120 },
    ])('predicted deaths match the server\'s at $lagMs ms lag and $jitterMs ms jitter', { timeout: 60_000 }, async (net, ctx) => {
        const { cs, sim, ...r } = await crowd(net, 4, 300);
        console.log(JSON.stringify(r));
        void cs; void sim;
        if (WORLD_FROM_ENV && r.serverDeaths <= 20) ctx.skip(`premise: only ${r.serverDeaths} deaths on this world`);
        expect(r.serverDeaths).toBeGreaterThan(20); // wandering really does hit rocks
        expect(r.missed + r.phantom).toBe(0);
    });

    it('you die on the tick of contact, before the server can say so, and respawn 3 s later', async (ctx) => {
        const { cs } = await crowd({ lagMs: 200, jitterMs: 30 }, 1, 60);
        const c = cs[0];
        // The first death not held back (one in the first second, while the clock settles, may be).
        const held = new Set(c.session.predictor.heldDeaths);
        const first = c.session.serverDeaths.find((t) => !held.has(t))!;
        // Some worlds (574268131) leave a lone wanderer alive for the whole minute: nothing to test there.
        if (WORLD_FROM_ENV && first === undefined) ctx.skip('premise: no death not held back in 60 s on this world');
        expect(c.session.predictor.predictedDeaths).toContain(first);
        // The local clock runs ahead of the server by half the round trip plus the buffer,
        // so the predicted death is drawn at least ~100 ms before Died could arrive.
        expect(c.session.clock.tick - c.session.latest!.tick).toBeGreaterThan(100 / TICK_MS);
        const s = c.session.predictor.state;
        expect(s.respawnTick === first + RESPAWN_TICKS || s.respawnTick > first).toBe(true);
    }, 30_000);

    it('another tab sees the death, at its death tick in its own (past) draw time', async () => {
        const sim = await startSim();
        const a = sim.join({ lagMs: 200, jitterMs: 30, seed: 1 });
        const b = sim.join({ lagMs: 200, jitterMs: 30, seed: 2 });
        await sim.run(500);
        sim.place(a, 5000, 5000);
        const bId = b.session.welcome!.you;
        // Keep A near B: A follows B around (as if it flew there), so B stays in view.
        const players = (sim.world as unknown as { players: Map<WebSocket, { ship: { x: number; y: number; vx: number; vy: number } }> }).players;
        sim.wander(b, 9);
        const follow = setInterval(() => {
            const bs = players.get(b.ws)!.ship;
            sim.place(a, Math.min(9900, bs.x + 300), bs.y);
        }, 500);
        const seen: Array<{ tick: number; interp: number; drawnAlive: boolean | undefined; gap: number; withSnapshot: boolean }> = [];
        let drawnBefore: { x: number; y: number } | undefined;
        let newestBefore = -1;
        const sampler = setInterval(() => {
            const interp = a.session.clock.interpTick(Date.now());
            a.session.interp.update(interp);
            const newest = a.session.interp.get(bId)?.newestTick ?? -1;
            a.session.takeDeaths(interp, (d) => {
                const withSnapshot = newestBefore < d.tick && newest >= d.tick;
                // How far the explosion is from where B was drawn the frame before.
                const gap = drawnBefore ? Math.hypot(drawnBefore.x - d.x, drawnBefore.y - d.y) : NaN;
                if (d.id === bId) seen.push({ tick: d.tick, interp, drawnAlive: undefined, gap, withSnapshot });
            });
            newestBefore = newest;
            const tr = a.session.interp.get(bId);
            drawnBefore = tr?.drawn && tr.pose.alive ? { x: tr.pose.x, y: tr.pose.y } : undefined;
            // One frame after the death plays, B is drawn dead.
            const last = seen[seen.length - 1];
            if (last && last.drawnAlive === undefined && interp > last.tick) {
                // Only a drawn track has a pose: B may have just come back into view.
                const track = a.session.interp.get(bId);
                if (track?.drawn) last.drawnAlive = track.pose.alive;
            }
        }, 1000 / 60);
        await sim.run(120_000);
        clearInterval(follow);
        clearInterval(sampler);
        const bDeaths = b.session.serverDeaths;
        expect(bDeaths.length).toBeGreaterThan(0);
        expect(seen.length).toBeGreaterThan(0);
        for (const s of seen) {
            expect(bDeaths).toContain(s.tick);
            // Played on the first frame whose draw time reached the death tick, or, if the
            // snapshot with B dead wasn't in yet (the buffer ran dry), on the frame it came.
            expect(s.interp - s.tick).toBeGreaterThanOrEqual(0);
            if (!s.withSnapshot) expect(s.interp - s.tick).toBeLessThan(1);
            if (s.drawnAlive !== undefined) expect(s.drawnAlive).toBe(false);
            // Where B was drawn: within one frame's flight (at most ~17 units a tick, frames half a tick apart).
            if (!Number.isNaN(s.gap)) expect(s.gap).toBeLessThan(17.2);
        }
        console.log(JSON.stringify({ deathsSeen: seen.length, gaps: seen.map((s) => +s.gap.toFixed(2)), waited: seen.filter((s) => s.withSnapshot && s.interp - s.tick >= 1).length }));
    }, 30_000);

    it('both tabs agree on the top 3, by id, score order and name; nobody ranks at the start', async () => {
        const sim = await startSim();
        const a = sim.join({ lagMs: 200, jitterMs: 30, seed: 1 });
        const b = sim.join({ lagMs: 200, jitterMs: 30, seed: 2 });
        const topsA: number[][] = [];
        const onTop = a.session.onTop.bind(a.session);
        a.session.onTop = (t) => { topsA.push(t.entries.map((e) => e.id)); onTop(t); };
        await sim.run(400);
        // The Top message after Welcome says nobody, as no one has scored yet; then someone does.
        expect(topsA[0]).toEqual([]);
        sim.wander(a, 1);
        sim.wander(b, 2);
        let agree = 0;
        let changes = 0;
        let last = '';
        let seenRows = 0;
        for (let i = 0; i < 600; i++) {
            await sim.run(100);
            const la = a.session.latest!;
            const lb = b.session.latest!;
            if (la.tick !== lb.tick) continue; // compare like with like
            expect(la.top.map((r) => r.id)).toEqual(lb.top.map((r) => r.id));
            expect(la.top.map((r) => r.score)).toEqual(lb.top.map((r) => r.score));
            // Best first, and only ships with a score.
            for (let k = 0; k < la.top.length; k++) {
                expect(la.top[k].score).toBeGreaterThan(0);
                if (k) expect(la.top[k].score).toBeLessThanOrEqual(la.top[k - 1].score);
            }
            // A ship with no score has no rank; one in the three has its place in it.
            const place = (s: typeof la, you: number) => s.top.findIndex((r) => r.id === you) + 1;
            for (const [c, snap] of [[a, la], [b, lb]] as const) {
                const inTop = place(snap, c.session.welcome!.you);
                if (inTop) expect(snap.yourRank).toBe(inTop);
                else if (snap.you.score === 0) expect(snap.yourRank).toBe(0);
            }
            // Not every row is named yet (a Top may be a moment behind), but a named one is 'sim'.
            for (const row of a.session.topNow()) expect(row.name).toBe('sim');
            seenRows += a.session.topNow().length;
            const key = la.top.map((r) => r.id).join();
            if (key !== last) changes++;
            last = key;
            agree++;
        }
        expect(agree).toBeGreaterThan(50);
        expect(seenRows).toBeGreaterThan(0);
        expect(changes).toBeGreaterThan(1);
        expect(topsA.length).toBeGreaterThan(1); // and a Top message for every change of the set after it
    }, 30_000);

    it('every id in a snapshot\'s top 3 was named by a Top sent to that socket before it, through joins, leaves and deaths', async () => {
        const sim = await startSim({ bots: 4 });
        const world = sim.world as unknown as { webSocketClose(ws: unknown, code: number): void };
        // Raw sockets see exactly what the World sent, in order: no network between.
        const named = (frames: ArrayBuffer[]) => {
            const known = new Set<number>();
            const seen = { snapshots: 0, rows: 0, tops: 0, ranks: new Set<number>() };
            for (const f of frames) {
                const t = messageType(f);
                if (t === MsgType.Top) {
                    seen.tops++;
                    for (const e of decodeTop(f)!.entries) known.add(e.id);
                } else if (t === MsgType.Snapshot) {
                    const snap = decodeSnapshot(f)!;
                    seen.snapshots++;
                    seen.ranks.add(snap.yourRank);
                    for (const r of snap.top) {
                        seen.rows++;
                        expect(known.has(r.id), `snapshot at ${snap.tick} names ${r.id} before any Top did`).toBe(true);
                    }
                }
            }
            return seen;
        };
        const early = sim.rawSocket();
        early.send(encodeHello('early'));
        const clients = [sim.join({ lagMs: 0, jitterMs: 0, seed: 1 }), sim.join({ lagMs: 0, jitterMs: 0, seed: 2 })];
        sim.wander(clients[0], 1);
        sim.wander(clients[1], 2);
        await sim.run(15_000);
        // One leaves (maybe in the three), another arrives late, in the middle of a ranking.
        world.webSocketClose(clients[0].ws, 1000);
        const late = sim.rawSocket();
        late.send(encodeHello('late'));
        const lateClient = sim.join({ lagMs: 0, jitterMs: 0, seed: 3 });
        sim.wander(lateClient, 3);
        await sim.run(30_000);
        world.webSocketClose(clients[1].ws, 1000);
        await sim.run(15_000);
        for (const sock of [early, late]) {
            const seen = named(sock.received);
            expect(seen.snapshots).toBeGreaterThan(100);
            expect(seen.rows, 'someone ranked').toBeGreaterThan(0);
            // The early socket sees the set change through the joins and leaves; the late one joined after most of that
            // (whether the set changes again before the end depends on what the bots do), so it needs only the Top it was sent.
            expect(seen.tops).toBeGreaterThan(sock === early ? 1 : 0);
        }
        // A Top is only sent when the set changed: no two in a row are the same set.
        const sets = early.received.filter((f) => messageType(f) === MsgType.Top).map((f) => decodeTop(f)!.entries.map((e) => e.id).sort((x, y) => x - y).join());
        for (let i = 1; i < sets.length; i++) expect(sets[i], `Top ${i}`).not.toBe(sets[i - 1]);
    }, 60_000);
});

describe('the stall rule', () => {
    it(`steps up to ${MAX_CATCH_UP} missed ticks in full; past that skips and gives live ships grace`, async () => {
        // An empty sky: with rocks, a ship that dies in the stepped ticks is given no grace (it is
        // not alive to be given it), and the world's random seed made that happen in about 1 run in 12.
        const sim = await startSim({ asteroids: 0 });
        sim.join({ lagMs: 0, jitterMs: 0 });
        await sim.run(1000);
        // A 0.5 s stall (15 ticks): all stepped, no grace.
        let before = sim.stats();
        vi.setSystemTime(Date.now() + 500);
        await sim.run(TICK_MS + 1);
        let after = sim.stats();
        expect(after.ticksRun - before.ticksRun).toBeGreaterThanOrEqual(15);
        expect(after.graceGiven).toBe(0);
        // A 2 s stall (60 ticks): the last 30 are stepped, the rest skipped, grace given.
        before = after;
        vi.setSystemTime(Date.now() + 2000);
        await sim.run(TICK_MS + 1);
        after = sim.stats();
        expect(after.ticksRun - before.ticksRun).toBeGreaterThanOrEqual(MAX_CATCH_UP);
        expect(after.ticksRun - before.ticksRun).toBeLessThanOrEqual(MAX_CATCH_UP + 2);
        expect(after.deaths).toBe(before.deaths);
        expect(after.graceGiven - before.graceGiven).toBe(1);
        expect(after.tick).toBe(Math.floor((Date.now() - (sim.world as unknown as { epochMs: number }).epochMs) / TICK_MS));
    });

    it('a rock that reaches a ship inside the stepped ticks still kills it, with no grace to save it', async () => {
        // One rock, from the fixed world seed, so where it will be is known. The ship sits on the
        // rock's path where the rock is 20 ticks into the last MAX_CATCH_UP ticks of a 2 s stall:
        // clear of it when the stall begins and on the first stepped tick, touching it later.
        const sim = await startSim({ asteroids: 1, seed: DEFAULT_WORLD_SEED });
        const c = sim.join({ lagMs: 0, jitterMs: 0 });
        // Past the spawn shield: it ends SHIELD_LINGER_TICKS after the first thrust.
        c.bits = INPUT_THRUST;
        await sim.run(500);
        c.bits = 0;
        await sim.run(SHIELD_LINGER_TICKS * TICK_MS + 1000);
        const t0 = sim.stats().tick;
        const stepFrom = t0 + 60 - MAX_CATCH_UP + 1;
        const field = makeField(DEFAULT_WORLD_SEED, 1);
        const rock = { x: 0, y: 0 };
        asteroidAt(field, 0, stepFrom + 20, rock);
        sim.place(c, rock.x, rock.y);
        const ship = (sim.world as unknown as { players: Map<WebSocket, { ship: { x: number; y: number; alive: boolean } }> }).players.get(c.ws)!.ship;
        const clear = (tick: number): boolean => {
            asteroidAt(field, 0, tick, rock);
            return Math.hypot(rock.x - ship.x, rock.y - ship.y) > field.radius[0] + SHIP_RADIUS;
        };
        // The test's own premise: clear until stepFrom + 10 (the stall's start included), touching by stepFrom + 20.
        for (let t = t0 - 5; t <= stepFrom + 10; t++) expect(clear(t)).toBe(true);
        expect(clear(stepFrom + 20)).toBe(false);

        const before = sim.stats();
        vi.setSystemTime(Date.now() + 2000);
        await sim.run(TICK_MS + 1);
        const after = sim.stats();
        expect(after.ticksRun - before.ticksRun).toBeGreaterThanOrEqual(MAX_CATCH_UP);
        expect(after.graceGiven - before.graceGiven).toBe(1); // it was alive when the ticks were skipped...
        expect(after.deaths - before.deaths).toBe(1); // ...and the rock still kills it: grace ended on the first clear tick
        expect(ship.alive).toBe(false);
    });
});

describe('a stalled world, with real clients over the network', () => {
    /**
     * Run 8 wandering players for 10 s, stall the World `stallMs`, then run 10 s more.
     * Each predicted death is timed (sampled every frame) so a phantom can be told apart:
     * `unknowable` ones were predicted before the client could have noticed the silence
     * (the last snapshot's trip plus SILENT_MS); `held` ones after, which the hold must stop.
     */
    async function stalled(stallMs: number, net: NetOptions, wakeLast = false, seed?: number) {
        const sim = await startSim({ seed });
        const cs = Array.from({ length: 8 }, (_, i) => sim.join({ ...net, seed: 30 + i }));
        cs.forEach((c, i) => sim.wander(c, 300 + i));
        const madeAt = cs.map(() => new Map<number, number>());
        setInterval(() => cs.forEach((c, i) => {
            for (const t of c.session.predictor.predictedDeaths) if (!madeAt[i].has(t)) madeAt[i].set(t, Date.now());
        }), 1000 / 60);
        await sim.run(10_000);
        const before = sim.stats();
        const stallAt = Date.now();
        sim.stall(stallMs, { wakeLast });
        await sim.run(stallMs + 10_000);
        const noticeAt = stallAt + (net.lagMs + net.jitterMs) / 2 + SILENT_MS + 1000 / 60;
        let unknowable = 0;
        let held = 0;
        cs.forEach((c, i) => {
            const last = c.session.latest!.tick;
            const server = new Set(c.session.serverDeaths);
            for (const t of c.session.predictor.predictedDeaths) {
                if (t > last || server.has(t)) continue;
                if (madeAt[i].get(t)! < noticeAt) unknowable++;
                else held++;
            }
        });
        return { sim, before, after: sim.stats(), unknowable, held };
    }

    /** Join a bare socket, stall the World 2 s (60 ticks), wait `afterMs` past its end, then flood stale-tick inputs. */
    async function staleFlood(afterMs: number) {
        const sim = await startSim();
        const sock = sim.rawSocket();
        sock.send(encodeHello('flood'));
        await sim.run(1000);
        sim.stall(2000);
        await sim.run(2000 + afterMs);
        const before = sim.stats();
        let sent = 0;
        while (!sock.closed && sent < 5000) sock.send(encodeInput(++sent, before.tick - 5, 0));
        return { sent, closed: sock.closed, before, after: sim.stats() };
    }

    it('a stale-tick flood inside the 1 s after a stall goes free only up to the stall\'s ticks + 30, then is closed as usual', async () => {
        const { sent, closed, before, after } = await staleFlood(50);
        const free = 60 + STALL_FREE_SPARE;
        expect(closed?.code).toBe(CLOSE_POLICY);
        // The free ones, then the whole budget, then the strikes: no more.
        expect(sent).toBeGreaterThan(free);
        expect(sent).toBeLessThanOrEqual(free + 2 + MSG_BURST + FLOOD_STRIKES);
        expect(after.droppedRate - before.droppedRate).toBe(FLOOD_STRIKES);
    });

    it('the same flood 2 s after the stall gets the normal 1008 close, nothing free', async () => {
        const { sent, closed } = await staleFlood(2000);
        expect(closed?.code).toBe(CLOSE_POLICY);
        expect(sent).toBeLessThanOrEqual(MSG_BURST + FLOOD_STRIKES + 2);
    });

    it.each([false, true])('a 10 s stall kicks nobody: the inputs queued meanwhile are late, not a flood (tick run after them: %s)', async (wakeLast) => {
        const { sim, before, after } = await stalled(10_000, { lagMs: 260, jitterMs: 40 }, wakeLast);
        const players = (sim.world as unknown as { players: Map<unknown, unknown> }).players;
        expect(after.kicked).toBe(0);
        expect(players.size).toBe(8);
        expect(after.droppedRate - before.droppedRate).toBe(0);
        // While silent, each client sends at the 15/s cap to find out when it is back: ~150 each.
        expect(after.droppedLate - before.droppedLate).toBeGreaterThan(8 * 100);
    }, 60_000);

    it.each([1000, 3000, 10_000])('a %i ms stall: no phantom death once the client can tell the server is silent', async (ms) => {
        const { unknowable, held, after, before } = await stalled(ms, { lagMs: 260, jitterMs: 40 });
        console.log(JSON.stringify({ stallMs: ms, held, unknowable, deaths: after.deaths - before.deaths, graceGiven: after.graceGiven - before.graceGiven }));
        expect(held).toBe(0);
    }, 60_000);

    /**
     * Asteroid fields (World seeds) on which a client predicted a death after a stall that the
     * server never ran (#58). The server runs its catch-up ticks dropping the clients' queued inputs
     * as stall-late, without a lead or a count, and a client sending an input every tick predicted
     * on from inputs the server was not applying, while its hold had let go (a stale first snapshot
     * with a lead; one lead, then leadless snapshots with the ack standing still). Each seed failed
     * on master before send-on-change (#60) and passes since, even with its `overdue` rule off, so
     * the change in how inputs are sent is what ended it. They stay as a record
     * of the shape, which can come back with any change to how inputs are sent.
     */
    it.each([
        [1000, 1444344041], [1000, 1957966034], [1000, 3711502885], [1000, 3872769170],
        [3000, 2232237635],
        [10_000, 3857938078], [10_000, 757901426], [10_000, 1267761086], [10_000, 2728929671], [10_000, 320675268],
    ])('a %i ms stall on world seed %i: no phantom death', async (ms, seed) => {
        const { held } = await stalled(ms, { lagMs: 260, jitterMs: 40 }, false, seed);
        expect(held).toBe(0);
    }, 60_000);

    /**
     * World seeds where, after a 10 s stall, a death the server ran was missed and a later one it
     * never ran was predicted (#67). The stale snapshots that arrive when the stall ends are
     * reconciled while deaths are still held, so the replay gives the ship grace through a rock
     * that really kills it; the first live snapshot matched that replay at its own tick, so nothing
     * stepped those frames again once the hold was off, and the graced ship flew on into another rock.
     * Both failed on 1b5ef68; since #68 changed the first inputs' timing they pass without the fix too,
     * so Predictor.test.ts holds the mechanism itself, and these stay as a record of the shape.
     */
    it.each([3770773659, 3526686823])('a 10 s stall on world seed %i: a death held in a replay is stepped again once deaths are not held', async (seed) => {
        const { held } = await stalled(10_000, { lagMs: 260, jitterMs: 40 }, false, seed);
        expect(held).toBe(0);
    }, 60_000);
});

describe('the leader leaving', () => {
    it('a tab joining after the leader left is not told the departed player is in the top 3', async () => {
        const sim = await startSim({ asteroids: 0 });
        const a = sim.join({ lagMs: 0, jitterMs: 0 });
        a.bits = INPUT_THRUST; // a shielded ship scores nothing: thrust, and the shield ends 1 s later
        await sim.run(3000); // a scores and leads
        const aId = a.session.welcome!.you;
        expect(a.session.latest!.top.map((r) => r.id)).toEqual([aId]);
        expect(a.session.latest!.yourRank).toBe(1);
        const world = sim.world as unknown as {
            webSocketClose(ws: unknown, code: number): void;
            webSocketMessage(ws: unknown, m: ArrayBuffer): void;
        };
        world.webSocketClose(a.ws, 1000); // the loop stops with nobody left
        const sent: ArrayBuffer[] = [];
        world.webSocketMessage({ send: (m: ArrayBuffer) => sent.push(m), close() {}, readyState: 1 }, encodeHello('b'));
        const tops = sent.filter((m) => messageType(m) === MsgType.Top).map((m) => decodeTop(m)!);
        expect(tops[0]).toEqual({ entries: [] });
    });
});
