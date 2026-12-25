/**
 * What each client *draws* of its own deaths, judged against the server's (from #90's attack). It
 * watches Session.frame's pose and the predicted state behind it, not the predictor's own counters:
 * - a **shown death**: the pose goes alive -> dead, at predicted tick T, with the client's lead then
 *   (predicted tick less the latest snapshot's: the most it was over the last second, as jitter moves it);
 * - a **death taken back**: the pose goes dead -> alive without a respawn (the life it comes back to
 *   began before the death was shown);
 * - a **jump back**: while alive in one life, from one frame to the next, the score drops, an upgrade
 *   (lasers, thrusters, missile, bubble) is lost, or a popped bubble un-pops.
 */
import { RESPAWN_TICKS } from '@stroids/shared';
import type { SimClient } from './netsim';

/** How far back (1 s) a shown death's lead is the most of. */
const LEAD_WINDOW_TICKS = 30;

export interface Shown {
    shown: Array<{ tick: number; at: number; lead: number }>;
    takenBack: Array<{ tick: number; shownAt: number; respawnTick: number }>;
    jumps: Array<{ tick: number; what: string; from: number; to: number }>;
}

/** Start watching what `c` draws. Call before the client's frames run. */
export function watchShown(c: SimClient): Shown {
    const j: Shown = { shown: [], takenBack: [], jumps: [] };
    const frame = c.session.frame.bind(c.session);
    let was = { alive: true, life: -1, score: 0, lasers: 1, thrusters: 0, missile: 0, bubble: 0, ready: 0, started: false };
    let lastShown = -1;
    const leads: Array<{ tick: number; lead: number }> = [];
    c.session.frame = (now, dt, bits, pose) => {
        const r = frame(now, dt, bits, pose);
        if (!r) return r;
        const p = c.session.predictor;
        const s = p.state;
        const tick = p.tick;
        leads.push({ tick, lead: tick - (c.session.latest?.tick ?? tick) });
        while (leads.length && leads[0].tick < tick - LEAD_WINDOW_TICKS) leads.shift();
        const cur = {
            alive: pose.alive, life: s.respawnTick, score: s.score, lasers: s.lasers, thrusters: s.thrusters,
            missile: +s.missile, bubble: +s.bubble, ready: s.bubbleReadyTick, started: true,
        };
        if (was.started) {
            if (was.alive && !cur.alive) {
                j.shown.push({ tick, at: now, lead: Math.max(...leads.map((x) => x.lead)) });
                lastShown = tick;
            } else if (!was.alive && cur.alive && tick - s.respawnTick > 5 && s.respawnTick < lastShown) {
                j.takenBack.push({ tick, shownAt: lastShown, respawnTick: s.respawnTick });
            }
            if (was.alive && cur.alive && was.life === cur.life) {
                for (const k of ['score', 'lasers', 'thrusters', 'missile', 'bubble'] as const) {
                    if (cur[k] < was[k]) j.jumps.push({ tick, what: k, from: was[k], to: cur[k] });
                }
                if (cur.bubble && was.bubble && cur.ready < was.ready && was.ready > tick) j.jumps.push({ tick, what: 'bubbleReady', from: was.ready, to: cur.ready });
            }
        }
        was = cur;
        return r;
    };
    return j;
}

/**
 * Score `j` against the server's deaths for the client, between ticks `from` and `to`. Each shown
 * death is matched to the nearest server death. A death the client heard of late shows late, by at
 * most its lead (`overLead` counts those later still); one shown early, or with no server death to
 * match within RESPAWN_TICKS after it, is a phantom.
 */
export function scoreShown(c: SimClient, j: Shown, from: number, to: number) {
    const server = c.session.serverDeaths.filter((t) => t > from && t <= to);
    const shown = j.shown.filter((s) => s.tick > from && s.tick <= to);
    let phantom = 0;
    let early = 0;
    let late = 0;
    let lateMax = 0;
    let overLead = 0;
    const off: Array<{ shown: number; server: number | undefined; lead: number }> = [];
    for (const s of shown) {
        const near = server.length ? server.reduce((a, b) => (Math.abs(b - s.tick) < Math.abs(a - s.tick) ? b : a)) : undefined;
        const d = near === undefined ? Infinity : s.tick - near;
        if (d !== 0 && !(d > 0 && d < RESPAWN_TICKS)) phantom++;
        if (d < 0) early++;
        if (d > 0 && Number.isFinite(d)) {
            late++;
            lateMax = Math.max(lateMax, d);
            if (d > s.lead) overLead++;
        }
        if (d !== 0) off.push({ shown: s.tick, server: near, lead: s.lead });
    }
    const missed = server.filter((t) => !shown.some((s) => s.tick >= t && s.tick < t + RESPAWN_TICKS)).length;
    return {
        server: server.length, shown: shown.length, phantom, early, late, lateMax, overLead, missed,
        takenBack: j.takenBack.filter((r) => r.tick > from && r.tick <= to).length,
        jumps: j.jumps.filter((x) => x.tick > from && x.tick <= to),
        off: off.slice(0, 8),
    };
}

export type ShownScore = ReturnType<typeof scoreShown>;

/** Several clients' scores as one. */
export function sumShown(rows: readonly ShownScore[]) {
    const sum = (k: 'server' | 'shown' | 'phantom' | 'early' | 'late' | 'overLead' | 'missed' | 'takenBack') => rows.reduce((a, r) => a + r[k], 0);
    return {
        server: sum('server'), shown: sum('shown'), phantom: sum('phantom'), early: sum('early'), late: sum('late'),
        lateMax: Math.max(0, ...rows.map((r) => r.lateMax)), overLead: sum('overLead'), missed: sum('missed'), takenBack: sum('takenBack'),
        jumps: rows.reduce((a, r) => a + r.jumps.length, 0), off: rows.flatMap((r) => r.off).slice(0, 6),
    };
}
