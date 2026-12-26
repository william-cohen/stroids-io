// The lock fuzzed through a real World (bots on, rocks on): random joins, leaves, idle kicks, deaths,
// shield flips and stalls, with invariants checked on every snapshot tick against a model written from
// issue #74, not from Combat.ts. From the attack on #82, kept as a regression test.
// Since #88 people also send inputs with a view lag (drifting, jumping, 255), and there are respawns
// and leave-and-rejoins inside the lag's window. The model keeps its own history of where every ship
// was and its own smoothed lag (from #88's text: clamp to VIEW_LAG_MAX, a tick per update), and tests
// targets there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    ANGLE_UNITS, LOCK_GRACE_TICKS, LOCK_RANGE, LOCK_TICKS, LockKind, MsgType, SNAPSHOT_EVERY, Threat, VIEW_LAG_MAX,
    decodeSnapshot, decodeWelcome, encodeHello, encodeInput, killShip, messageType, type ShipState, type Snapshot,
} from '@stroids/shared';
import { World } from '../src/World';

interface Ship { id: number; ship: ShipState; ws?: WebSocket; lastInputAt?: number; viewLag?: number }
interface Internals {
    players: Map<WebSocket, Ship>;
    everyone: Set<Ship>;
    bots: Set<Ship>;
    nextId: number;
    tick: number;
    combat: {
        locks: Map<Ship, { kind: number; id: number; since: number; target?: Ship }>;
        lockOf(p: Ship): { kind: number; id: number; since: number };
        update(...a: unknown[]): void;
        record(...a: unknown[]): void;
        spend(p: Ship, t: number): void;
        history: { lagOf(p: Ship): number; size: number };
    };
}

function rngOf(seed: number) {
    return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function boot(opts: { bots: number; idleMs?: number; rocks?: number; startTick?: number }) {
    const epoch = 1_766_448_000_000;
    vi.useFakeTimers({ now: epoch + (opts.startTick ?? 0) * (1000 / 30) });
    const storage = new Map<string, unknown>([['epochMs', epoch], ['seed', 0x5eed]]);
    const ctx = {
        storage: { get: async (k: string) => storage.get(k), put: async () => {} },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [], acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    const world = new World(ctx, { IDLE_TIMEOUT_MS: opts.idleMs ?? 1e9, BOTS: opts.bots } as never, Date.now, opts.rocks ?? 500);
    await vi.advanceTimersByTimeAsync(0);
    return { world, w: world as unknown as Internals };
}

function fakeSocket(onSnap: (s: Snapshot) => void, state: { you: number }) {
    return {
        send(data: ArrayBuffer | Uint8Array) {
            const copy = data instanceof Uint8Array ? data.slice().buffer : data.slice(0);
            const t = messageType(copy);
            if (t === MsgType.Welcome) state.you = decodeWelcome(copy)!.you;
            if (t === MsgType.Snapshot) onSnap(decodeSnapshot(copy)!);
        },
        close() {}, readyState: 1,
    } as unknown as WebSocket;
}

// --- the model: geometry from the issue text, floats, borderline-tolerant ---
const ARC = Math.PI / 6;
function geom(h: ShipState, o: { x: number; y: number }) {
    const dx = o.x - h.x, dy = o.y - h.y, d = Math.hypot(dx, dy);
    const ang = (h.angle * 2 * Math.PI) / ANGLE_UNITS;
    const off = d === 0 ? Math.PI : Math.acos(Math.max(-1, Math.min(1, (dx * Math.cos(ang) + dy * Math.sin(ang)) / d)));
    return { d, off };
}
const definitelyIn = (h: ShipState, o: Pos) => { const g = geom(h, o); return g.d < LOCK_RANGE - 2 && g.off < ARC - 0.004; };
const definitelyOut = (h: ShipState, o: Pos) => { const g = geom(h, o); return g.d > LOCK_RANGE + 2 || g.off > ARC + 0.004; };

// --- the model's view lag (#88): where each ship was, and each shooter's smoothed lag ---
interface Pos { x: number; y: number }
interface Past { from: number; last: number; life: number; at: Map<number, Pos>; lag: number }
/** Where `o` was `back` ticks before t, or where its run (one life, no gaps) began if later. */
function thenOf(past: Past | undefined, o: Ship, back: number, t: number): Pos {
    if (!past || past.last !== t) return o.ship;
    return past.at.get(Math.max(past.from, t - back)) ?? o.ship;
}

describe('the lock, fuzzed through a real World', () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
        it(`seed ${seed}: invariants hold on every snapshot tick`, async () => {
            const rnd = rngOf(seed * 7919);
            const { world, w } = await boot({ bots: 6, idleMs: 1e9, startTick: seed === 6 ? 5_000_000 : 0 });
            w.nextId = 65528; // so person ids wrap through 0xffff and meet the bots' ids
            const sockets: { ws: WebSocket; st: { you: number } }[] = [];
            const violations: string[] = [];
            const snapsNow = new Map<number, Snapshot>();
            const say = (m: string) => { if (violations.length < 12) violations.push(m); };
            let curT = -1;

            const join = () => {
                if (sockets.length >= 6) return;
                const st = { you: 0 };
                const ws = fakeSocket((s) => {
                    snapsNow.set(st.you, s);
                    checkSnapshot(st.you, s);
                }, st);
                sockets.push({ ws, st });
                world.webSocketMessage(ws, encodeHello('P' + sockets.length));
            };
            const leave = (i: number) => {
                const [{ ws }] = sockets.splice(i, 1);
                world.webSocketClose(ws, 1000);
            };

            // model state per ship object
            interface M { kind: number; target?: Ship; since: number; gap: number; wasValid: boolean }
            const model = new Map<Ship, M>();
            let prevT = -1;
            const pasts = new Map<Ship, Past>();
            let lagsSeen = 0, lagMax = 0;
            // Each ship's last shot, from the World's own Combat.spend: the one thing that moves a lock's `since` (#111).
            const spent = new Map<Ship, number>();
            const origSpend = w.combat.spend.bind(w.combat);
            w.combat.spend = (p: Ship, t: number) => { spent.set(p, t); origSpend(p, t); };
            const origRecord = w.combat.record.bind(w.combat);
            w.combat.record = (...a: unknown[]) => {
                origRecord(...a);
                const t = a[1] as number;
                for (const p of w.everyone) {
                    let past = pasts.get(p);
                    if (!past) pasts.set(p, past = { from: t, last: -1, life: -1, at: new Map(), lag: 0 });
                    if (!p.ship.alive) { past.last = -1; continue; }
                    // A new run: a new life, a gap, or a jump no ship can fly in a tick (17.2 a tick at most; 19 is the line).
                    const prev = past.at.get(t - 1);
                    const jump = !!prev && Math.hypot(p.ship.x - prev.x, p.ship.y - prev.y) > 19;
                    if (past.last !== t - 1 || past.life !== p.ship.respawnTick || jump) { past.from = t; past.life = p.ship.respawnTick; past.at.clear(); }
                    past.last = t;
                    past.at.set(t, { x: p.ship.x, y: p.ship.y });
                    past.at.delete(t - 20);
                }
                for (const k of [...pasts.keys()]) if (!w.everyone.has(k)) pasts.delete(k);
            };

            const check = (t: number) => {
                const everyone = [...w.everyone];
                // The lag each shooter is tested with: what it last sent, clamped, a tick per update at most.
                for (const h of everyone) {
                    const past = pasts.get(h);
                    if (!past) { say(`t=${t} ship ${h.id} has no history`); continue; }
                    const want = Math.min(VIEW_LAG_MAX, Math.max(0, h.viewLag ?? 0));
                    past.lag += Math.sign(want - past.lag);
                    const got = w.combat.history.lagOf(h);
                    if (got !== past.lag) say(`t=${t} ship ${h.id}: server view lag ${got}, model ${past.lag} (sent ${h.viewLag})`);
                    if (got < 0 || got > VIEW_LAG_MAX) say(`t=${t} ship ${h.id}: view lag ${got} outside 0..${VIEW_LAG_MAX}`);
                    lagsSeen++; lagMax = Math.max(lagMax, got);
                }
                const then = (h: Ship, o: Ship) => thenOf(pasts.get(o), o, pasts.get(h)?.lag ?? 0, t);
                const skipped = prevT >= 0 ? t - prevT - SNAPSHOT_EVERY : 0;
                // leak and dangling references
                if (w.combat.locks.size !== everyone.length) say(`t=${t} locks.size ${w.combat.locks.size} != everyone ${everyone.length}`);
                if (w.combat.history.size !== everyone.length) say(`t=${t} history.size ${w.combat.history.size} != everyone ${everyone.length}`);
                for (const [p, l] of w.combat.locks) {
                    if (!w.everyone.has(p)) say(`t=${t} lock held by a ship that left (id ${p.id})`);
                    if (l.target && !w.everyone.has(l.target)) say(`t=${t} lock on a ship that left (id ${l.target.id})`);
                }
                const ids = new Set<number>();
                for (const p of everyone) { if (ids.has(p.id)) say(`t=${t} duplicate ship id ${p.id}`); ids.add(p.id); }
                for (const h of everyone) {
                    const l = w.combat.locks.get(h);
                    if (!l) { say(`t=${t} ship ${h.id} has no lock entry after update`); continue; }
                    const prev = model.get(h);
                    const holderOk = h.ship.alive && !h.ship.shielded;
                    if (!holderOk && l.kind !== LockKind.None) say(`t=${t} ship ${h.id} alive=${h.ship.alive} shielded=${h.ship.shielded} still holds lock kind ${l.kind}`);
                    if (l.kind === LockKind.Ship) {
                        const o = l.target;
                        if (!o) { say(`t=${t} ship ${h.id}: Ship lock without target`); continue; }
                        if (o === h) say(`t=${t} ship ${h.id} locked itself`);
                        if (o.id !== l.id) say(`t=${t} ship ${h.id}: lock.id ${l.id} != target.id ${o.id}`);
                        if (!o.ship.alive || o.ship.shielded) say(`t=${t} ship ${h.id} holds a lock on ${o.id} alive=${o.ship.alive} shielded=${o.ship.shielded}`);
                        // continuity
                        if (prev && prev.kind === LockKind.Ship && prev.target === o) {
                            // `since` moves while a lock lasts only when a shot uses it up (#111), to that shot's tick,
                            // after the last check; never otherwise, stalls included, so a victim's countdown stays exact.
                            const shot = spent.get(h);
                            const used = shot !== undefined && shot > prevT && shot <= t && l.since === shot;
                            if (l.since !== prev.since && !used) say(`t=${t} ship ${h.id}: same target ${o.id}, since moved ${prev.since} -> ${l.since} (skip ${skipped})`);
                        } else {
                            if (l.since !== t) say(`t=${t} ship ${h.id}: new target ${o.id} but since=${l.since} (not t)`);
                            // A new lock only on a ship the screen showed in the arc: never from before a respawn, a leave or a stall.
                            if (definitelyOut(h.ship, then(h, o))) say(`t=${t} ship ${h.id} began a lock on ${o.id} where the screen had it out of the arc`);
                        }
                    } else if (l.kind === LockKind.Rock) {
                        if (prev && prev.kind === LockKind.Rock && prev.target === undefined && l.id === (prev as unknown as { id: number }).id) {
                            // same rock: since preserved (+skip)
                        }
                    } else if (l.since !== 0 || l.id !== 0) say(`t=${t} ship ${h.id}: no lock but id/since = ${l.id}/${l.since}`);

                    // no unfair retention / no missed lock, with the model's own geometry
                    const m: M = prev ?? { kind: 0, since: 0, gap: 0, wasValid: false };
                    if (l.kind === LockKind.Ship && l.target) {
                        if (prev && prev.kind === LockKind.Ship && prev.target === l.target) {
                            m.gap = definitelyOut(h.ship, then(h, l.target)) ? m.gap + SNAPSHOT_EVERY : 0;
                            if (m.gap > LOCK_GRACE_TICKS + SNAPSHOT_EVERY) say(`t=${t} ship ${h.id} kept ${l.target.id} out of the arc for ${m.gap} ticks`);
                        } else m.gap = 0;
                    } else m.gap = 0;
                    if (holderOk) {
                        const safe = everyone.filter((o) => o !== h && o.ship.alive && !o.ship.shielded && definitelyIn(h.ship, then(h, o)));
                        if (safe.length && l.kind !== LockKind.Ship) say(`t=${t} ship ${h.id} has ${safe.length} ship(s) clearly in arc+range (e.g. ${safe[0].id}) but lock kind=${l.kind}`);
                    }
                    m.kind = l.kind; m.target = l.target; m.since = l.since;
                    (m as unknown as { id: number }).id = l.id;
                    model.set(h, m);
                }
                for (const k of [...model.keys()]) if (!w.everyone.has(k)) model.delete(k);
                prevT = t;
            };

            // every snapshot sent: header lock == server lock, threats == who has a lock on me
            function checkSnapshot(id: number, s: Snapshot) {
                const me = [...w.everyone].find((p) => p.id === id);
                if (!me) { return; }
                const l = w.combat.locks.get(me);
                if (!l) return;
                if (s.lock.kind !== l.kind || s.lock.id !== l.id || s.lock.since !== l.since) say(`t=${s.tick} snapshot header lock ${JSON.stringify(s.lock)} != server ${l.kind}/${l.id}/${l.since}`);
                for (const o of w.everyone) {
                    if (o === me) continue;
                    const ol = w.combat.locks.get(o);
                    const attacking = !!ol && ol.kind === LockKind.Ship && ol.target === me;
                    const entry = s.others.find((e) => e.id === o.id);
                    if (attacking) {
                        if (!entry) { const g = geom(o.ship, me.ship); if (g.d > 990) continue; // only a teleport (a respawn, here by the fuzz) leaves view while a lock is in grace
                         say(`t=${s.tick} ship ${o.id} locks ${me.id} but is not in ${me.id}'s snapshot (dist ${g.d.toFixed(0)}, victim alive=${me.ship.alive} shielded=${me.ship.shielded}, attacker alive=${o.ship.alive}; visible=${(me as unknown as {visible?: Set<unknown>}).visible?.has(o)}; lastSnapTick=${s.tick} worldTick=${w.tick})`); continue; }
                        const want = s.tick - ol!.since >= LOCK_TICKS ? Threat.Locked : Threat.Locking;
                        if (entry.threat !== want) say(`t=${s.tick} threat byte ${entry.threat} want ${want} (${o.id}->${me.id})`);
                    } else if (entry && entry.threat) say(`t=${s.tick} ${me.id} warned of ${o.id} (threat ${entry.threat}) with no attacker`);
                }
            }

            const orig = w.combat.update.bind(w.combat);
            w.combat.update = (...a: unknown[]) => { orig(...a); check(a[2] as number); };

            join(); join();
            let lockedTicks = 0, rocksLocked = 0, stalls = 0, respawns = 0, rejoins = 0;
            // Each socket's input seq and the view lag it sends: drifting, with jumps.
            const sent = new Map<WebSocket, { seq: number; lag: number }>();
            const sendInputs = () => {
                for (const { ws } of sockets) {
                    if (rnd() < 0.6) continue;
                    const st = sent.get(ws) ?? { seq: 0, lag: Math.floor(rnd() * 16) };
                    const r = rnd();
                    st.lag = r < 0.05 ? 255 : r < 0.1 ? 0 : r < 0.13 ? Math.floor(rnd() * 256) : Math.max(0, Math.min(20, st.lag + Math.round((rnd() - 0.5) * 3)));
                    sent.set(ws, st);
                    world.webSocketMessage(ws, encodeInput(++st.seq, w.tick + 2, 0, st.lag));
                }
            };
            for (let step = 0; step < 1800; step++) {
                const r = rnd();
                const people = [...w.players.values()];
                if (people.length === 0) { sockets.length = 0; join(); join(); }
                if (r < 0.01) join();
                else if (r < 0.02 && sockets.length > 1) leave(Math.floor(rnd() * sockets.length));
                else if (r < 0.025 && people.length > 1) people[Math.floor(rnd() * people.length)].lastInputAt = 0; // idle kick at the next second
                else if (r < 0.06) {
                    // cluster: put a few ships facing each other
                    const all = [...w.everyone];
                    const c = all[Math.floor(rnd() * all.length)];
                    for (const o of all) if (rnd() < 0.6) {
                        o.ship.x = Math.fround(Math.max(0, Math.min(10000, c.ship.x + (rnd() - 0.5) * 900)));
                        o.ship.y = Math.fround(Math.max(0, Math.min(10000, c.ship.y + (rnd() - 0.5) * 900)));
                        o.ship.angle = Math.floor(rnd() * ANGLE_UNITS);
                        o.ship.vx = 0; o.ship.vy = 0;
                    }
                    for (const o of all) if (rnd() < 0.7) { o.ship.shielded = false; o.ship.shieldLinger = 0; }
                    // point a couple at someone
                    for (const o of all) if (rnd() < 0.5) {
                        const q = all[Math.floor(rnd() * all.length)];
                        if (q !== o) o.ship.angle = ((Math.round((Math.atan2(q.ship.y - o.ship.y, q.ship.x - o.ship.x) * ANGLE_UNITS) / (2 * Math.PI)) % ANGLE_UNITS) + ANGLE_UNITS) % ANGLE_UNITS;
                    }
                } else if (r < 0.09) {
                    const all = [...w.everyone]; const o = all[Math.floor(rnd() * all.length)];
                    if (o.ship.alive) killShip(o.ship, w.tick);
                } else if (r < 0.11) {
                    const all = [...w.everyone]; const o = all[Math.floor(rnd() * all.length)];
                    o.ship.shielded = rnd() < 0.5; // spawn protection starting / ending out of the blue
                } else if (r < 0.115 && stalls < 6) {
                    stalls++;
                    vi.setSystemTime(Date.now() + 500 + Math.floor(rnd() * 4000)); // the next wake sees a stall and skips ticks
                } else if (r < 0.135) {
                    // A respawn inside the view lag's window, with no tick dead between: a new life somewhere else.
                    const all = [...w.everyone]; const o = all[Math.floor(rnd() * all.length)];
                    if (o.ship.alive) {
                        respawns++;
                        o.ship.respawnTick = w.tick + 1;
                        o.ship.x = Math.fround(Math.max(0, Math.min(10000, o.ship.x + (rnd() - 0.5) * 1200)));
                        o.ship.y = Math.fround(Math.max(0, Math.min(10000, o.ship.y + (rnd() - 0.5) * 1200)));
                        o.ship.shielded = rnd() < 0.3;
                    }
                } else if (r < 0.145 && sockets.length > 1) {
                    // Leave and come straight back: a new ship, maybe with a recycled id, inside the window.
                    rejoins++;
                    leave(Math.floor(rnd() * sockets.length));
                    join();
                }
                sendInputs();
                await vi.advanceTimersByTimeAsync(34);
                for (const h of w.everyone) { const l = w.combat.locks.get(h); if (l?.kind === LockKind.Ship && w.tick - l.since >= LOCK_TICKS) lockedTicks++; if (l?.kind === LockKind.Rock) rocksLocked++; }
            }
            console.log(`seed ${seed}: ticks ${w.tick}, completed-lock ticks ${lockedTicks}, rock-lock ticks ${rocksLocked}, stalls ${stalls}, respawns ${respawns}, rejoins ${rejoins}, view lags checked ${lagsSeen} (max ${lagMax}), people ${w.players.size}, ships ${w.everyone.size}`);
            expect(violations).toEqual([]);
            expect(lagMax).toBe(VIEW_LAG_MAX);
            if (seed !== 4) expect(lockedTicks).toBeGreaterThan(0);
        }, 60_000);
    }
});

describe('one non-finite ship in a real World', () => {
    it('does not stop snapshots to everyone else', async () => {
        const { world, w } = await boot({ bots: 0 });
        const got: number[] = [];
        const st1 = { you: 0 }, st2 = { you: 0 };
        const ws1 = fakeSocket((s) => got.push(s.tick), st1);
        const ws2 = fakeSocket(() => {}, st2);
        world.webSocketMessage(ws1, encodeHello('A'));
        world.webSocketMessage(ws2, encodeHello('B'));
        await vi.advanceTimersByTimeAsync(300);
        const before = got.length;
        expect(before).toBeGreaterThan(2);
        const bad = w.players.get(ws2)!;
        bad.ship.shielded = false; bad.ship.x = NaN;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await vi.advanceTimersByTimeAsync(1000);
        console.log(`snapshots to A: ${before} before the NaN ship, ${got.length - before} in the following second`);
        expect(got.length - before).toBeGreaterThan(5);
    });
});
