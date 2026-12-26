/**
 * The balance table (#80): the real World, stepped by hand in virtual time as pace.ts does, with one
 * idle person (so the bots run). How lives end (rock, laser, missile), how long they last, how many
 * kills a minute, what loadouts ships hold, and what missiles do. One bot can be made "player-like":
 * alert, careful with rocks, after upgrades, and as quick to fight as a middling bot, standing in for
 * a new player who keeps moving.
 *
 * Used by balance.test.ts: `BAL_WORLDS=12 BAL_SECONDS=300 npx vitest run test/balance.test.ts`; unset, a smoke run.
 */
import { vi } from 'vitest';
import { DeathCause, LOCK_TICKS, LockKind, MissileEnd, TICK_RATE, encodeHello, heldUpgrades, type LockView, type ShipState } from '@stroids/shared';
import { World } from '../src/World';

export function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Ship { id: number; ship: ShipState; name: string }
interface Temper { hunter: boolean; aggression: number; react: number; wobble: number; horizon: number; margin: number; lapse: number; cruise: number; overshoot: number; forager: boolean }
interface Died { p: Ship; killer: number; cause: DeathCause }
interface Inside {
    bots: Set<Ship>;
    players: Map<unknown, Ship>;
    combat: {
        stats: { shots: number; hits: number; rocks: number; wide: number; kills: number };
        lockOf(p: Ship): LockView;
        shoot(shooter: Ship, bolt: { aim: LockView }, ...rest: unknown[]): void;
    };
    missiles?: { stats: { fired: number; ships: number; rocks: number; expired: number; walls: number }; launch: (...a: unknown[]) => unknown; end: (f: { shooter: Ship }, t: number, why: number, ...rest: unknown[]) => void };
    brains: { temperOf(h: Ship): Temper | undefined; isAce(h: Ship): boolean; hunting(): Array<{ ace: Ship; target: Ship }>; stats: Record<string, number> };
    lives: { died: Died[]; endTick: (...a: unknown[]) => void };
    stopLoop(): void;
}

export type Cause = 'rock' | 'laser' | 'missile';
export type Kind = 'player' | 'ace' | 'bot';
export interface Life { who: 'player' | 'bot'; ace: boolean; seconds: number; died: boolean; cause?: Cause; byPlayer: boolean; byHunter: boolean; peak: number; killer?: Kind }

export interface Result {
    seconds: number;
    bots: number;
    lives: Life[];
    shots: number;
    /** Bolts that hit a ship, hit a rock in the way, went wide. */
    hits: number;
    blocked: number;
    wide: number;
    kills: number;
    /** Kills the player-like bot made. */
    playerKills: number;
    missiles: { fired: number; ships: number; rocks: number; expired: number; walls: number };
    /** Samples of how many upgrades each live ship held (index: count 0..6). */
    held: number[];
    /** What the player-like bot was in for: locks begun on it by other ships (any age, and complete ones) and bolts fired at it. */
    threat: { locks: number; fullLocks: number; boltsAt: number };
    /** Kills by what the killer was (over every death, a person's too), and the aces' deaths and who dealt them. */
    killsBy: Record<Kind, number>;
    /** The aces' own missiles (#107): launched, and how each ended (a ship, a rock, anything else). */
    aceMissiles: { fired: number; ships: number; rocks: number };
    aceDeaths: { total: number; byPlayer: number; byAce: number };
    /** Ticks an ace was fighting the idle person, and the ticks two were. */
    hunted: { ticks: number; doubled: number };
}

/**
 * Player-like bots. `careful`: alert (reacts in 0.23 s, rarely lapses), wide of rocks, forages, fights
 * when it meets someone. `novice`: a new player who keeps moving: slower (0.4 s), aims worse, gives
 * rocks less room, drifts off more, and neither hunts nor forages.
 */
export const PLAYERS = {
    careful: { hunter: false, aggression: 0.5, react: 7, wobble: 40, horizon: 80, margin: 60, lapse: 0.01, cruise: 0.8, overshoot: 1, forager: true },
    novice: { hunter: false, aggression: 0.3, react: 12, wobble: 120, horizon: 50, margin: 30, lapse: 0.06, cruise: 0.7, overshoot: 3, forager: false },
} satisfies Record<string, Temper>;
export type Persona = keyof typeof PLAYERS;

export async function runWorld(o: { seed: number; seconds: number; bots: number; player?: Persona }): Promise<Result> {
    vi.useFakeTimers({ now: 1_766_448_000_000 });
    vi.spyOn(Math, 'random').mockImplementation(rng(o.seed ^ 0x9e3779b9));
    const storage = new Map<string, unknown>([['epochMs', Date.now()], ['seed', o.seed >>> 0]]);
    const ctx = {
        storage: {
            get: async (k: string) => storage.get(k),
            put: async (x: Record<string, unknown>) => { for (const [k, v] of Object.entries(x)) storage.set(k, v); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
        getWebSockets: () => [],
        acceptWebSocket: () => {},
    } as unknown as DurableObjectState;
    try {
        const world = new World(ctx, { BOTS: o.bots } as never);
        await vi.advanceTimersByTimeAsync(0);
        const w = world as unknown as Inside;
        world.webSocketMessage({ send() {}, close() {}, readyState: 1 } as unknown as WebSocket, encodeHello('idle'));
        w.stopLoop();

        // The player-like bot stands in for an ordinary bot, never an ace.
        const player = o.player ? [...w.bots].find((b) => !w.brains.isAce(b)) : undefined;
        if (player) Object.assign(w.brains.temperOf(player)!, PLAYERS[o.player!]);

        // Every death, as the World tells its players: who, and what did it.
        const deaths = new Map<Ship, Died>();
        let playerKills = 0;
        const killsBy: Record<Kind, number> = { player: 0, ace: 0, bot: 0 };
        const aceMissiles = { fired: 0, ships: 0, rocks: 0 };
        if (w.missiles) {
            const launch = w.missiles.launch.bind(w.missiles);
            const endM = w.missiles.end.bind(w.missiles);
            w.missiles.launch = (shooter: unknown, ...a: unknown[]) => {
                if (started && w.brains.isAce(shooter as Ship)) aceMissiles.fired++;
                return launch(shooter, ...a);
            };
            w.missiles.end = (f, t, why, ...a) => {
                if (started && w.brains.isAce(f.shooter)) {
                    if (why === MissileEnd.Ship) aceMissiles.ships++;
                    else if (why === MissileEnd.Rock) aceMissiles.rocks++;
                }
                return endM(f, t, why, ...a);
            };
        }
        const aceDeaths = { total: 0, byPlayer: 0, byAce: 0 };
        const kindOf = (b: Ship): Kind => (b === player ? 'player' : w.brains.isAce(b) ? 'ace' : 'bot');
        const end = w.lives.endTick.bind(w.lives);
        w.lives.endTick = (...a: unknown[]) => {
            for (const d of w.lives.died) {
                deaths.set(d.p, d);
                const killer = d.killer ? [...w.bots].find((k) => k.id === d.killer) : undefined;
                if (killer && started) killsBy[kindOf(killer)]++;
                if (started && w.bots.has(d.p) && w.brains.isAce(d.p)) {
                    aceDeaths.total++;
                    if (killer && kindOf(killer) === 'player') aceDeaths.byPlayer++;
                    if (killer && kindOf(killer) === 'ace') aceDeaths.byAce++;
                }
                if (player && d.killer === player.id && d.p !== player) playerKills++;
            }
            end(...a);
        };

        // Bolts aimed at the player, from any ship but itself.
        let boltsAt = 0;
        const shoot = w.combat.shoot.bind(w.combat);
        w.combat.shoot = (shooter, bolt, ...rest) => {
            if (player && shooter !== player && bolt.aim.kind === LockKind.Ship && bolt.aim.id === player.id) boltsAt++;
            shoot(shooter, bolt, ...rest);
        };
        const locking = new Set<string>();
        const locked = new Set<string>();

        const hunted = { ticks: 0, doubled: 0 };
        let started = false;
        let tick = 0;
        const step = (n: number) => { for (let i = 0; i < n; i++) world.step(++tick); };
        step(5 * TICK_RATE);
        const c0 = { ...w.combat.stats };
        boltsAt = 0;
        locking.clear();
        locked.clear();
        const m0 = { ...(w.missiles?.stats ?? { fired: 0, ships: 0, rocks: 0, expired: 0, walls: 0 }) };
        playerKills = 0;
        hunted.ticks = hunted.doubled = 0;
        killsBy.player = killsBy.ace = killsBy.bot = 0;
        aceMissiles.fired = aceMissiles.ships = aceMissiles.rocks = 0;
        aceDeaths.total = aceDeaths.byPlayer = aceDeaths.byAce = 0;
        started = true;
        deaths.clear();

        const lives: Life[] = [];
        const tracks = new Map<Ship, { start: number; alive: boolean; peak: number }>();
        const held = [0, 0, 0, 0, 0, 0, 0];
        const total = Math.round(o.seconds * TICK_RATE);
        const causeOf = (d: Died | undefined): Cause => (!d || d.cause === DeathCause.Rock ? 'rock' : d.cause === DeathCause.Missile ? 'missile' : 'laser');
        for (let done = 0; done < total; done += 3) {
            step(3);
            if (player?.ship.alive) {
                for (const b of w.bots) {
                    if (b === player) continue;
                    const lk = w.combat.lockOf(b);
                    if (lk.kind !== LockKind.Ship || lk.id !== player.id) continue;
                    const key = `${b.id}:${lk.since}`;
                    locking.add(key);
                    if (tick - lk.since >= LOCK_TICKS) locked.add(key);
                }
            }
            {
                const after = new Map<Ship, number>();
                for (const h of w.brains.hunting()) after.set(h.target, (after.get(h.target) ?? 0) + 1);
                for (const [target, n] of after) {
                    if (n > 1) hunted.doubled += 3;
                    if (!w.bots.has(target)) hunted.ticks += 3;
                }
            }
            for (const b of w.bots) {
                const s = b.ship;
                let tr = tracks.get(b);
                if (!tr) tracks.set(b, (tr = { start: tick, alive: s.alive, peak: 0 }));
                if (tr.alive && !s.alive) {
                    const d = deaths.get(b);
                    deaths.delete(b);
                    const killer = d?.killer ? [...w.bots].find((k) => k.id === d.killer) : undefined;
                    const byHunter = !!killer && killer !== player && !!w.brains.temperOf(killer)?.hunter;
                    lives.push({ who: b === player ? 'player' : 'bot', ace: w.brains.isAce(b), seconds: (tick - tr.start) / TICK_RATE, died: true, cause: causeOf(d), byPlayer: !!player && d?.killer === player.id, byHunter, peak: tr.peak, killer: killer ? kindOf(killer) : undefined });
                    tr.alive = false;
                } else if (!tr.alive && s.alive) tracks.set(b, (tr = { start: tick, alive: true, peak: 0 }));
                if (s.alive) {
                    const n = heldUpgrades(s).length;
                    tr.peak = Math.max(tr.peak, n);
                    held[Math.min(6, n)]++;
                }
            }
        }
        for (const [b, tr] of tracks) if (tr.alive) lives.push({ who: b === player ? 'player' : 'bot', ace: w.brains.isAce(b), seconds: (tick - tr.start) / TICK_RATE, died: false, byPlayer: false, byHunter: false, peak: tr.peak });
        const m1 = w.missiles?.stats ?? m0;
        return {
            seconds: o.seconds, bots: w.bots.size, lives,
            shots: w.combat.stats.shots - c0.shots, hits: w.combat.stats.hits - c0.hits, blocked: w.combat.stats.rocks - c0.rocks, wide: w.combat.stats.wide - c0.wide, kills: w.combat.stats.kills - c0.kills, playerKills,
            missiles: { fired: m1.fired - m0.fired, ships: m1.ships - m0.ships, rocks: m1.rocks - m0.rocks, expired: m1.expired - m0.expired, walls: m1.walls - m0.walls },
            held,
            threat: { locks: locking.size, fullLocks: locked.size, boltsAt },
            killsBy, aceMissiles, aceDeaths, hunted,
        };
    } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    }
}

const median = (xs: number[]): number | null => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
};

/** Life lengths at the 10th, 25th, 50th, 75th and 90th centiles. */
const quantiles = (xs: number[]): string => {
    if (!xs.length) return '-';
    const s = [...xs].sort((a, b) => a - b);
    return [0.1, 0.25, 0.5, 0.75, 0.9].map((q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))])).join(' / ');
};

/**
 * The table's numbers for a set of worlds. Median life counts lives cut short by the run's end at
 * their length so far (so it is a floor), and is given for ended lives too.
 */
export function summarize(rs: Result[]): Record<string, unknown> {
    const minutes = rs.reduce((a, r) => a + r.seconds, 0) / 60;
    const all = rs.flatMap((r) => r.lives);
    const split = (ls: Life[]) => {
        const dead = ls.filter((l) => l.died);
        const n = (c: Cause) => dead.filter((l) => l.cause === c).length;
        const pct = (c: Cause) => (dead.length ? Math.round((100 * n(c)) / dead.length) : 0);
        return {
            lives: ls.length, deaths: dead.length,
            rock: n('rock'), laser: n('laser'), missile: n('missile'),
            split: `${pct('rock')}% rock / ${pct('laser')}% laser / ${pct('missile')}% missile`,
            byHunter: dead.length ? Math.round((100 * dead.filter((l) => l.byHunter).length) / dead.length) + '%' : '-',
            medianLife: median(ls.map((l) => l.seconds)), medianEnded: median(dead.map((l) => l.seconds)),
            quartiles: quantiles(ls.map((l) => l.seconds)),
            under10s: ls.length ? Math.round((100 * dead.filter((l) => l.seconds < 10).length) / ls.length) + '%' : '-',
            byCauseMedian: Object.fromEntries((['rock', 'laser', 'missile'] as const).map((c) => [c, median(dead.filter((l) => l.cause === c).map((l) => l.seconds))])),
            overAMinute: ls.length ? Math.round((100 * ls.filter((l) => l.seconds >= 60).length) / ls.length) + '%' : '-',
            peakUpgrades: [0, 1, 2, 3, 4].map((k) => ls.filter((l) => Math.min(4, l.peak) === k).length).join(' / ') + ' (0/1/2/3/4+)',
        };
    };
    const held = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rs) r.held.forEach((v, i) => (held[i] += v));
    const hs = held.reduce((a, b) => a + b, 0) || 1;
    const m = rs.reduce((a, r) => ({ fired: a.fired + r.missiles.fired, ships: a.ships + r.missiles.ships, rocks: a.rocks + r.missiles.rocks, expired: a.expired + r.missiles.expired, walls: a.walls + r.missiles.walls }), { fired: 0, ships: 0, rocks: 0, expired: 0, walls: 0 });
    return {
        worlds: rs.length, seconds: rs[0]?.seconds, bots: rs[0]?.bots,
        killsPerMin: +(rs.reduce((a, r) => a + r.kills, 0) / minutes).toFixed(2),
        shotsPerMin: +(rs.reduce((a, r) => a + r.shots, 0) / minutes).toFixed(2),
        bolts: (() => {
            const t = rs.reduce((a, r) => ({ s: a.s + r.shots, h: a.h + r.hits, b: a.b + r.blocked, w: a.w + r.wide }), { s: 0, h: 0, b: 0, w: 0 });
            const p = (n: number) => (t.s ? Math.round((100 * n) / t.s) + '%' : '-');
            return `${p(t.h)} hit / ${p(t.b)} blocked / ${p(t.w)} wide`;
        })(),
        bots_: split(all.filter((l) => l.who === 'bot' && !l.ace)),
        player: split(all.filter((l) => l.who === 'player')),
        aces: split(all.filter((l) => l.ace)),
        // #107: kills per minute alive, by what the killer was, and who killed the player-like bot.
        deadliness: (() => {
            const kills = rs.reduce((a, r) => ({ ace: a.ace + r.killsBy.ace, bot: a.bot + r.killsBy.bot, player: a.player + r.killsBy.player }), { ace: 0, bot: 0, player: 0 });
            const alive = (f: (l: Life) => boolean) => all.filter(f).reduce((a, l) => a + l.seconds, 0) / 60;
            const aceMin = alive((l) => l.ace);
            const botMin = alive((l) => l.who === 'bot' && !l.ace);
            const playerMin = alive((l) => l.who === 'player');
            const dead = all.filter((l) => l.who === 'player' && l.died);
            const share = (k: Kind | undefined) => (dead.length ? Math.round((100 * dead.filter((l) => l.killer === k).length) / dead.length) : 0);
            const ad = rs.reduce((a, r) => ({ t: a.t + r.aceDeaths.total, p: a.p + r.aceDeaths.byPlayer, a: a.a + r.aceDeaths.byAce }), { t: 0, p: 0, a: 0 });
            const h = rs.reduce((a, r) => ({ t: a.t + r.hunted.ticks, d: a.d + r.hunted.doubled }), { t: 0, d: 0 });
            return {
                aceKillsPerMinAlive: aceMin ? +(kills.ace / aceMin).toFixed(2) : null, aceAliveMinutes: +aceMin.toFixed(0),
                botKillsPerMinAlive: botMin ? +(kills.bot / botMin).toFixed(2) : null, botAliveMinutes: +botMin.toFixed(0),
                playerKillsPerMinAlive: playerMin ? +(kills.player / playerMin).toFixed(2) : null,
                playerKilledBy: `${share('ace')}% ace / ${share('bot')}% ordinary bot / ${share(undefined)}% rock or other`,
                playerKilledByAce: dead.filter((l) => l.killer === 'ace').length, playerDeaths: dead.length,
                aceMissiles: (() => { const m = rs.reduce((a, r) => ({ f: a.f + r.aceMissiles.fired, s: a.s + r.aceMissiles.ships, r: a.r + r.aceMissiles.rocks }), { f: 0, s: 0, r: 0 }); return { fired: m.f, hitShip: m.s, burstOnRock: m.r, hitRate: m.f ? Math.round((100 * m.s) / m.f) + '%' : '-' }; })(),
                aceDeaths: ad.t, aceKilledByPlayer: ad.p, aceKilledByAce: ad.a,
                aceHuntsIdlePersonSeconds: Math.round(h.t / 30), twoAcesOnOneShipSeconds: Math.round(h.d / 30),
            };
        })(),
        // Per minute the player was alive: locks begun on it, complete ones, and bolts fired at it.
        playerThreat: (() => {
            const alive = all.filter((l) => l.who === 'player').reduce((a, l) => a + l.seconds, 0) / 60;
            const t = rs.reduce((a, r) => ({ l: a.l + r.threat.locks, f: a.f + r.threat.fullLocks, b: a.b + r.threat.boltsAt }), { l: 0, f: 0, b: 0 });
            return { aliveMinutes: +alive.toFixed(1), locksPerMin: +(t.l / alive).toFixed(2), fullLocksPerMin: +(t.f / alive).toFixed(2), boltsAtPerMin: +(t.b / alive).toFixed(2) };
        })(),
        playerKillsPerMin: +(rs.reduce((a, r) => a + r.playerKills, 0) / minutes).toFixed(2),
        heldShare: held.slice(0, 5).map((v, i) => `${i}: ${Math.round((100 * (i === 4 ? held.slice(4).reduce((a, b) => a + b, 0) : v)) / hs)}%`).join(', '),
        missiles: { ...m, hitRate: m.fired ? Math.round((100 * m.ships) / m.fired) + '%' : '-' },
    };
}
