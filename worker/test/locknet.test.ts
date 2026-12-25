import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUT_THRUST, LOCK_TICKS, LockKind, TICK_MS, Threat, type Snapshot } from '@stroids/shared';
import { startSim, type NetOptions, type SimClient } from './netsim';
import { shownThreats } from '../../client/src/game/combat/lockState';

beforeEach(() => { vi.useFakeTimers({ now: 1_766_448_000_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const pct = (xs: number[], p: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

/** Two players over the simulated network, out of spawn protection, parked by hand. */
async function duel(net: NetOptions) {
    const sim = await startSim({ asteroids: 0 });
    const a = sim.join({ ...net, seed: 11 });
    const b = sim.join({ ...net, seed: 22 });
    await sim.run(1000);
    // Thrust once (ends spawn protection a second later), then sit still.
    a.bits = b.bits = INPUT_THRUST;
    await sim.run(200);
    a.bits = b.bits = 0;
    await sim.run(1500);
    const players = (sim.world as unknown as { players: Map<WebSocket, { id: number; ship: { angle: number; shielded: boolean } }> }).players;
    const server = (c: SimClient) => players.get(c.ws)!;
    const combat = (sim.world as unknown as { combat: { lockOf(p: unknown): { kind: number; id: number; since: number } } }).combat;
    /** a at the middle facing +x; b `dx` along x from it. */
    const park = (dx: number) => {
        sim.place(a, 5000, 5000);
        server(a).ship.angle = 0;
        sim.place(b, 5000 + dx, 5000);
    };
    return { sim, a, b, server, combat, park };
}

describe('the lock over a simulated network (real World, real client Sessions)', () => {
    it('at lag 200 jitter 30: the attacker sees its lock fill and complete, the victim a countdown, then LOCKED', async () => {
        const { sim, a, b, server, combat, park } = await duel({ lagMs: 200, jitterMs: 30 });
        expect(server(a).ship.shielded || server(b).ship.shielded).toBe(false);
        const aId = a.session.welcome!.you;
        const bId = b.session.welcome!.you;
        const epoch = a.session.welcome!.epochMs;

        // When each side first hears of each lock: wrap the victim's and attacker's snapshot handlers.
        let warnedAt = 0;
        let lockedAt = 0;
        let attackerAt = 0;
        const orig = b.session.onSnapshot.bind(b.session);
        b.session.onSnapshot = (snap: Snapshot, now: number) => {
            orig(snap, now);
            const t = b.session.threats.get(aId);
            if (t && !warnedAt) warnedAt = now;
            if (t?.locked && !lockedAt) lockedAt = now;
        };
        const origA = a.session.onSnapshot.bind(a.session);
        a.session.onSnapshot = (snap: Snapshot, now: number) => {
            origA(snap, now);
            if (snap.lock.kind === LockKind.Ship && !attackerAt) attackerAt = now;
        };
        // The moment the victim's screen turns LOCKED: its predicted clock passing the lock's end.
        let shownLockedAt = 0;
        const probe = setInterval(() => {
            const shown = shownThreats(b.session.threats, b.session.clock.currentTick());
            if (shown[0]?.locked && !shownLockedAt) shownLockedAt = Date.now();
        }, 1);

        const warn: number[] = [];
        const attacker: number[] = [];
        const locked: number[] = [];
        const shownEarly: number[] = [];
        for (let trial = 0; trial < 30; trial++) {
            park(-300); // behind: no lock
            await sim.run(800 + trial * 7); // vary the phase against snapshots and jitter
            expect(b.session.threats.size).toBe(0);
            warnedAt = lockedAt = attackerAt = shownLockedAt = 0;
            park(300);
            await sim.run(2600);
            const lock = combat.lockOf(server(a));
            expect(lock).toMatchObject({ kind: LockKind.Ship, id: bId });
            const startMs = epoch + lock.since * TICK_MS;
            const endMs = epoch + (lock.since + LOCK_TICKS) * TICK_MS;
            // The victim's countdown starts from the server's own tick, exactly.
            expect(b.session.threats.get(aId)!.since).toBe(lock.since);
            expect(a.session.latest!.lock).toEqual({ kind: LockKind.Ship, id: bId, since: lock.since });
            expect(a.session.latest!.others.find((o) => o.id === bId)!.threat).toBe(Threat.None);
            expect(b.session.latest!.others.find((o) => o.id === aId)!.threat).toBe(Threat.Locked);
            warn.push(warnedAt - startMs);
            attacker.push(attackerAt - startMs);
            locked.push(lockedAt - endMs);
            shownEarly.push(endMs - shownLockedAt);
        }
        clearInterval(probe);
        const row = (name: string, xs: number[]) => `| ${name} | ${Math.round(pct(xs, 0))} | ${Math.round(pct(xs, 50))} | ${Math.round(pct(xs, 95))} | ${Math.round(Math.max(...xs))} |`;
        console.log([
            '| ms, 30 locks at lag 200 jitter 30 | min | p50 | p95 | max |', '|---|---|---|---|---|',
            row('victim warned, after the server starts the lock', warn),
            row('attacker sees its lock start, after the server', attacker),
            row('victim told LOCKED, after the server completes it', locked),
            row("victim's screen shows LOCKED, before the server completes it", shownEarly),
        ].join('\n'));
        // One way is 100 ± 15 ms: the warning is a snapshot sent the tick the lock starts.
        expect(Math.max(...warn)).toBeLessThanOrEqual(100 + 15 + 5);
        // The countdown runs on the predicted clock, so LOCKED shows before the server gets there.
        expect(Math.min(...shownEarly)).toBeGreaterThan(0);
    });

    it('turning away for longer than the grace loses the lock for both sides; a new one starts from zero', async () => {
        const { sim, a, b, server, combat, park } = await duel({ lagMs: 150, jitterMs: 30 });
        const aId = a.session.welcome!.you;
        park(300);
        await sim.run(1000);
        const first = combat.lockOf(server(a)).since;
        expect(first).toBeGreaterThan(0);
        // Turn half round for 0.2 s (6 ticks, inside the grace) and back: the same lock.
        server(a).ship.angle = 2048;
        await sim.run(200);
        server(a).ship.angle = 0;
        await sim.run(500);
        expect(combat.lockOf(server(a)).since).toBe(first);
        // Away for 0.6 s: lost, and both screens hear it.
        server(a).ship.angle = 2048;
        await sim.run(600);
        expect(combat.lockOf(server(a)).kind).toBe(LockKind.None);
        await sim.run(300);
        expect(a.session.latest!.lock.kind).toBe(LockKind.None);
        expect(b.session.threats.has(aId)).toBe(false);
        server(a).ship.angle = 0;
        await sim.run(500);
        expect(combat.lockOf(server(a)).since).toBeGreaterThan(first + 30);
        expect(b.session.threats.get(aId)!.since).toBe(combat.lockOf(server(a)).since);
    });
});
