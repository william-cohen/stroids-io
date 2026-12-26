/**
 * One kill counts once (#105). A ship with three lasers fires a volley whose bolts leave 5 ticks apart and
 * land 15 ticks after leaving, so the second and third are decided (and told to everyone) before the first
 * kills. The real World, real client Sessions over the simulated network, and the shooter's real HudFeed and
 * BoltView, wired as Game.ts wires them. Every bolt is rolled as a hit (the World's dice always say yes), so
 * a volley is three hits on one ship.
 *
 * What the shooter's screen says: KILL +250 once per kill the server paid for (a Points effect told to it),
 * SHIELDED for a bolt a bubble took, nothing for a bolt that reaches a ship already dead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Container } from 'pixi.js';
import { ANGLE_UNITS, EffectKind, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST, KILL_POINTS, TELEGRAPH_TICKS, TICK_RATE, asteroidsNear, rockTaken, type NearIndex } from '@stroids/shared';
import { startSim, type SimClient } from './netsim';
import { HudFeed } from '../../client/src/game/HudFeed';
import { BoltView, type Scene } from '../../client/src/game/combat/BoltView';
import type { HudNote } from '../../client/src/game/hud/HudState';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

interface Srv { id: number; ship: { x: number; y: number; vx: number; vy: number; angle: number; alive: boolean; lasers: number; missile: boolean; bubble: boolean; bubbleReadyTick: number; score: number } }
interface Inside { players: Map<WebSocket, Srv>; combat: { random: () => number; stats: { kills: number; shots: number; hits: number } }; lives: { index: NearIndex }; tick: number }

/** A word the shooter's screen said, and when: the interp tick it was drawn at. */
interface Said { text: string; atMs: number; interpTick: number }

/** One client's screen: the HudFeed and BoltView Game.ts wires to its Session, run every frame. */
function screen(c: SimClient) {
    const feed = new HudFeed(1280, 720, false, 'shooter');
    const bolts = new BoltView(new Container());
    bolts.onLanded = (shot, absorbed, past) => feed.onLanded(shot, absorbed, Date.now(), past);
    const said: Said[] = [];
    const seen = new Set<HudNote>();
    const paid: number[] = [];
    const onEffect = c.session.onEffect.bind(c.session);
    c.session.onEffect = (e) => {
        if (e.kind === EffectKind.Points && e.value === KILL_POINTS) paid.push(e.tick);
        onEffect(e);
        feed.onEffect(e);
    };
    const view = { center: { x: 0, y: 0 }, scale: { x: 1 } };
    const session = c.session as unknown as { frame: (...x: unknown[]) => boolean };
    const frame = session.frame.bind(session);
    session.frame = (...x: unknown[]) => {
        const ok = frame(...x);
        if (!ok) return ok;
        const s = c.session, now = x[0] as number, dt = x[1] as number;
        const tick = s.clock.currentTick(), interpTick = s.clock.interpTick(now);
        const you = s.welcome?.you;
        if (you === undefined || !s.field || !s.latest) return ok;
        const scene: Scene = { you, own: c.pose, tick, interpTick, interp: s.interp, field: s.field, diedBefore: (id, t) => s.diedBefore(id, t) };
        s.takeShots((shot) => {
            feed.onShot(shot, s);
            bolts.addShot(shot, scene);
        });
        s.takeBreaks((b) => bolts.addBreak(b, scene));
        bolts.update(dt, scene);
        feed.update(s, c.pose, view, tick, now, s.clock.rttMs);
        for (const n of feed.state.notes) {
            if (seen.has(n)) continue;
            seen.add(n);
            said.push({ text: n.text, atMs: now, interpTick });
        }
        return ok;
    };
    return {
        feed, bolts, said, paid,
        words: () => said.map((n) => n.text),
        count: (text: string) => said.filter((n) => n.text === text).length,
    };
}

const KILL = `KILL +${KILL_POINTS}`;
const ms = (ticks: number) => Math.round((ticks * 1000) / TICK_RATE);

/**
 * A shooter with three lasers and a target, 400 apart, facing it, locked for 2 s. `fire()` presses Q once
 * and runs `ms`. The dice always say hit. `rocks`: the world's own sky, not an empty one.
 */
async function duel(lagMs: number, opts: { lasers?: number; bubble?: boolean; missile?: boolean; rocks?: boolean; shooters?: number } = {}) {
    const sim = await startSim(opts.rocks ? {} : { asteroids: 0 });
    const a = sim.join({ lagMs, jitterMs: 30, seed: 11 });
    const b = sim.join({ lagMs, jitterMs: 30, seed: 12 });
    // A second shooter, to the side of the target and facing it.
    const c = opts.shooters === 2 ? sim.join({ lagMs, jitterMs: 30, seed: 13 }) : undefined;
    await sim.run(600);
    const w = sim.world as unknown as Inside;
    const srvA = w.players.get(a.ws)!, srvB = w.players.get(b.ws)!, srvC = c && w.players.get(c.ws)!;
    const all = c ? [a, b, c] : [a, b];
    const setUp = () => {
        sim.place(a, 4800, 5000);
        sim.place(b, 5200, 5000);
        if (c) sim.place(c, 5200, 4600);
        srvA.ship.angle = 0; // facing +x, at b
        if (srvC) srvC.ship.angle = ANGLE_UNITS / 4; // facing +y, at b
    };
    setUp();
    for (const x of all) x.bits = INPUT_THRUST; // ends spawn protection
    await sim.run(1500);
    for (const x of all) x.bits = 0;
    setUp();
    for (const s of [srvA, srvC]) if (s) { s.ship.lasers = opts.lasers ?? 3; s.ship.missile = !!opts.missile; }
    if (opts.bubble) { srvB.ship.bubble = true; srvB.ship.bubbleReadyTick = 0; }
    w.combat.random = () => 0;
    const shooter = screen(a), other = c && screen(c);
    await sim.run(2600);
    const press = async (who: SimClient, bits: number) => {
        who.bits = bits;
        await sim.run(100);
        who.bits = 0;
    };
    return {
        sim, a, b, c, w, srvA, srvB, shooter, other, bId: b.session.welcome!.you,
        press,
        /** Q once, then `ms` more. */
        async fire(more = 3000) {
            await press(a, INPUT_FIRE_LASER);
            await sim.run(more);
        },
    };
}

describe('a volley of three hits on one unshielded ship', () => {
    for (const lagMs of [0, 100, 200]) {
        it(`pays 250 once and says KILL +250 once, at ${lagMs} ms of lag`, async () => {
            const d = await duel(lagMs);
            await d.fire();
            // The server: three bolts decided, all hits, one ship killed, one payment told to the shooter.
            expect(d.w.combat.stats.shots).toBe(3);
            expect(d.w.combat.stats.hits).toBe(3);
            expect(d.w.combat.stats.kills).toBe(1);
            expect(d.shooter.paid).toHaveLength(1);
            // The screen: one word, for the one kill, and two bolts that flew on through where the ship was.
            expect(d.shooter.words()).toEqual([KILL]);
            expect(d.shooter.bolts.shown).toMatchObject({ bolts: 3, hits: 1, dead: 2 });
            // It shows as the ship blows up: the interp tick has reached the kill (the Points land 15 ticks after it).
            const said = d.shooter.said[0], killTick = d.shooter.paid[0] - TELEGRAPH_TICKS;
            console.log(`lag ${lagMs}: KILL shows ${ms(said.interpTick - killTick)} ms after the landing is drawn`);
            expect(said.interpTick - killTick).toBeLessThan(2);
            expect(said.interpTick - killTick).toBeGreaterThanOrEqual(0);
            vi.clearAllTimers();
        });
    }

    it('says SHIELDED for the bolt a bubble takes, then KILL once, and nothing for the third', async () => {
        for (const lagMs of [0, 200]) {
            const d = await duel(lagMs, { bubble: true });
            await d.fire();
            expect(d.w.combat.stats.kills).toBe(1);
            expect(d.shooter.paid).toHaveLength(1);
            expect(d.shooter.words()).toEqual(['SHIELDED', KILL]);
            expect(d.shooter.bolts.shown).toMatchObject({ absorbed: 1, hits: 1, dead: 1 });
            vi.clearAllTimers();
        }
    });

    it('says nothing, and pays nothing, when a rock killed the ship while the bolts were on their way', async () => {
        for (const lagMs of [0, 200]) {
            const d = await duel(lagMs, { rocks: true });
            await d.press(d.a, INPUT_FIRE_LASER);
            while (d.w.combat.stats.shots < 3) await d.sim.run(10);
            // The target meets a rock: the three bolts are decided (hits), none has landed.
            const t = d.w.tick + 1, found: { x: number; y: number }[] = [];
            asteroidsNear(d.w.lives.index, t, d.srvB.ship.x, d.srvB.ship.y, 600, (i, x, y) => { if (!rockTaken(d.w.lives.index.field, i, t)) found.push({ x, y }); });
            expect(found.length, 'a rock within 600 of the target').toBeGreaterThan(0);
            d.sim.place(d.b, found[0].x, found[0].y);
            await d.sim.run(3000);
            expect(d.srvB.ship.alive || d.w.combat.stats.kills === 0).toBe(true);
            expect(d.w.combat.stats.kills).toBe(0);
            expect(d.shooter.paid).toHaveLength(0);
            expect(d.shooter.words()).toEqual([]);
            expect(d.shooter.bolts.shown.hits).toBe(0);
            vi.clearAllTimers();
        }
    });

    it('says KILL once even when the victim has gone out of view (no Died reaches us, the points do)', async () => {
        for (const lagMs of [0, 200]) {
            const d = await duel(lagMs, { lasers: 1 });
            await d.press(d.a, INPUT_FIRE_LASER);
            await d.sim.run(100);
            d.sim.place(d.b, 5200, 8500); // 3500 away: past the world's view of 1000
            await d.sim.run(3000);
            expect(d.w.combat.stats.kills).toBe(1);
            expect(d.shooter.paid).toHaveLength(1);
            expect(d.shooter.words()).toEqual([KILL]);
            vi.clearAllTimers();
        }
    });
});

describe('two shooters on one ship', () => {
    it('pays and says KILL to the one the server paid, whichever bolt gets there first or whether they land together', async () => {
        for (const lagMs of [0, 200]) {
            for (let k = 0; k <= 8; k++) {
                const d = await duel(lagMs, { lasers: 1, shooters: 2 });
                // Q from both, k frames apart (0: the same frame, so very likely the same tick).
                d.a.bits = INPUT_FIRE_LASER;
                await d.sim.run(k * 17);
                d.c!.bits = INPUT_FIRE_LASER;
                await d.sim.run(100);
                d.a.bits = d.c!.bits = 0;
                await d.sim.run(3000);
                const said = d.shooter.count(KILL) + d.other!.count(KILL);
                expect([lagMs, k, d.w.combat.stats.kills]).toEqual([lagMs, k, 1]);
                expect([lagMs, k, d.shooter.paid.length + d.other!.paid.length]).toEqual([lagMs, k, 1]);
                expect([lagMs, k, said]).toEqual([lagMs, k, 1]);
                // Whoever was paid is who said it.
                expect(d.shooter.count(KILL)).toBe(d.shooter.paid.length);
                expect(d.other!.count(KILL)).toBe(d.other!.paid.length);
                vi.clearAllTimers();
            }
        }
    });
});

describe('a missile and a bolt on one ship', () => {
    it('are paid once between them, and said once, at every offset between them', async () => {
        const outcomes = new Set<string>();
        let sawDead = 0;
        for (const lagMs of [0, 200]) {
            for (let k = 0; k <= 36; k += 2) {
                // Two shooters: a shot uses the lock up (#111), so one ship's bolt can't follow its own
                // missile within 2 s. The first holds its lock the missile's 3 s; the second fires k ticks on.
                const d = await duel(lagMs, { lasers: 1, missile: true, shooters: 2 });
                await d.sim.run(500);
                await d.press(d.a, INPUT_FIRE_MISSILE);
                await d.sim.run(ms(k));
                await d.press(d.c!, INPUT_FIRE_LASER);
                await d.sim.run(3000);
                const kills = d.w.combat.stats.kills;
                const paid = d.shooter.paid.length + d.other!.paid.length;
                const said = d.shooter.count(KILL) + d.other!.count(KILL);
                const label = [lagMs, k, kills, paid, said];
                expect(label.slice(2)).toEqual([kills, kills, kills]);
                expect(kills, label.join()).toBeLessThanOrEqual(1);
                outcomes.add(`${kills}`);
                if (d.other!.bolts.shown.dead > 0) sawDead++;
                vi.clearAllTimers();
            }
        }
        // Some offsets killed, and every one that did said so once.
        expect(outcomes.has('1')).toBe(true);
        // ...and in some, the bolt reached a ship the missile had already killed.
        expect(sawDead).toBeGreaterThan(0);
        console.log(`missile + bolt: ${sawDead} of the offsets had the bolt land on a ship already dead`);
    });
});
