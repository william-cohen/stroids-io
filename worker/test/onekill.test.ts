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
import { EffectKind, INPUT_FIRE_LASER, INPUT_THRUST, KILL_POINTS, TICK_RATE } from '@stroids/shared';
import { startSim, type SimClient } from './netsim';
import { HudFeed } from '../../client/src/game/HudFeed';
import { BoltView, type Scene } from '../../client/src/game/combat/BoltView';
import type { HudNote } from '../../client/src/game/hud/HudState';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

interface Srv { id: number; ship: { x: number; y: number; vx: number; vy: number; angle: number; alive: boolean; lasers: number; bubble: boolean; bubbleReadyTick: number; score: number } }
interface Inside { players: Map<WebSocket, Srv>; combat: { random: () => number; stats: { kills: number; shots: number; hits: number } }; tick: number }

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
        const scene: Scene = { you, own: c.pose, tick, interpTick, interp: s.interp, field: s.field };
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
    return { feed, bolts, said, paid, count: (text: string) => said.filter((n) => n.text === text).length };
}

/**
 * A shooter with three lasers and a target, 400 apart, facing it, locked for 2 s. `fire()` presses Q once
 * and runs `ms`. The dice always say hit.
 */
async function duel(lagMs: number, opts: { lasers?: number; targetBubble?: boolean } = {}) {
    const sim = await startSim({ asteroids: 0 });
    const a = sim.join({ lagMs, jitterMs: 30, seed: 11 });
    const b = sim.join({ lagMs, jitterMs: 30, seed: 12 });
    await sim.run(600);
    const w = sim.world as unknown as Inside;
    const srvA = w.players.get(a.ws)!, srvB = w.players.get(b.ws)!;
    sim.place(a, 4800, 5000);
    sim.place(b, 5200, 5000);
    a.bits = b.bits = INPUT_THRUST; // ends spawn protection
    await sim.run(1500);
    a.bits = b.bits = 0;
    sim.place(a, 4800, 5000);
    sim.place(b, 5200, 5000);
    srvA.ship.angle = 0; // facing +x, at b
    srvA.ship.lasers = opts.lasers ?? 3;
    if (opts.targetBubble) { srvB.ship.bubble = true; srvB.ship.bubbleReadyTick = 0; }
    w.combat.random = () => 0;
    const shooter = screen(a);
    await sim.run(2600);
    return {
        sim, a, b, w, srvA, srvB, shooter, bId: b.session.welcome!.you,
        async fire(ms = 3000) {
            a.bits = INPUT_FIRE_LASER;
            await sim.run(100);
            a.bits = 0;
            await sim.run(ms);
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
            // The screen: one word, for the one kill.
            expect(d.shooter.count(`KILL +${KILL_POINTS}`)).toBe(1);
            vi.clearAllTimers();
        });
    }
});

void TICK_RATE;
