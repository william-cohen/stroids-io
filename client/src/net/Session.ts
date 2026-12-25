import {
    EffectKind, LOCK_TICKS, MISSILE_COOLDOWN_TICKS, MISSILE_SPEED, MissileEnd, NO_INPUT_LEAD, SNAPSHOT_EVERY, ShotResult, TICK_MS, TICK_RATE, Threat, angleDelta, asteroidAt,
    breakRock, cosA, makeField, makeNearIndex, sinA,
    type AsteroidField, type Died, type EffectAt, type Enter, type InputBits, type Leader, type Leave, type MissileGone, type MissileState,
    type RockBreak, type Shot, type Snapshot, type Welcome,
} from '@stroids/shared';
import { Interpolator } from '../interp/Interpolator';
import { MissileTracks } from '../interp/MissileTracks';
import { ServerClock } from './ServerClock';
import { Predictor, type Pose } from '../predict/Predictor';

/** Further behind than this (a background tab) and prediction restarts from the server. */
const MAX_CATCH_UP_TICKS = 30;
/**
 * No snapshot for this long (they come every 67 ms, so 3 or 4 missing) and the server
 * or the line is stalled: predicted deaths are held (see Predictor.deathsHeld) until a
 * snapshot shows our inputs reaching the server in time again.
 */
export const SILENT_MS = 250;
/**
 * After a resync, a late input or a silence, the clock is unsettled for this long, and the
 * heartbeat comes every few ticks (Predictor.FAST_HEARTBEAT_TICKS) so it gets feedback.
 */
export const UNSETTLED_MS = 2000;
const SNAPSHOT_MS = SNAPSHOT_EVERY * TICK_MS;
/** Longest an other ship's death waits for the snapshot that has it dead (1 s). */
const DEATH_WAIT_TICKS = 30;
/**
 * A missile chasing us is drawn at our tick, where it really is relative to us; launched, it is
 * drawn at the interp tick, by its shooter as drawn. It moves from one to the other over its first
 * MISSILE_BLEND_TICKS of flight (1 s), or sooner as it nears us: from MISSILE_BLEND_FAR away to
 * MISSILE_BLEND_NEAR, so one launched close by is still where it really is before it can touch us.
 * Eased at both ends: catching up the round trip (about 8 ticks of flight at 200 ms) it is drawn at
 * most about 1.4 times its speed, with no sudden lunge (10 ticks, unbent, drew it at twice).
 */
export const MISSILE_BLEND_TICKS = 30;
/**
 * Another ship this near a missile's path to us (from where it is to where we are, in a snapshot)
 * may take it first, which prediction can't see: from then on that missile isn't run forward but
 * drawn behind like any other, and the server's word settles whether it hits us.
 */
export const MISSILE_CONTEST_RANGE = 150;
export const MISSILE_BLEND_FAR = 400;
export const MISSILE_BLEND_NEAR = 60;

/** A missile as drawn this frame. */
export interface DrawnMissile {
    id: number;
    shooter: number;
    target: number;
    x: number;
    y: number;
    /** Binary angle, fractional. */
    angle: number;
    /** It is chasing us and run forward with us (drawn at our tick). One another ship may take first is chasing us too, with `target`, but drawn behind. */
    chasingUs: boolean;
}

/**
 * The missile's numbers for the HUD (#83), in one place: seconds until it can fire again (0 when
 * ready), the whole cooldown, and the nearest missile chasing us as drawn, if any.
 */
export interface MissileHud {
    left: number;
    cooldown: number;
    inbound: { id: number; x: number; y: number; shooter: number } | undefined;
}

/** Where a missile ended on screen, for the drawing's burst. */
export interface MissileBurst { id: number; target: number; x: number; y: number; why: MissileEnd }

/**
 * One connection's netcode, without the socket or the screen: the server clock, the
 * local ship's prediction and their counters. Game.ts feeds it messages and frames;
 * tests drive the same object against the real World over a simulated network.
 */
export class Session {
    readonly clock = new ServerClock();
    readonly predictor: Predictor;
    /** The other ships in view, drawn behind the clock's interp tick. */
    readonly interp = new Interpolator();
    welcome: Welcome | undefined;
    latest: Snapshot | undefined;
    lateInputs = 0;
    /** When the last snapshot came, by the frame clock. */
    private lastSnapshotAt = 0;
    /** An input we sent is overdue at the server (Predictor.overdue): it is running without it. */
    private overdue = false;
    /** Until when the clock is unsettled (see UNSETTLED_MS). */
    private unsettledUntil = 0;
    /**
     * Set by a silence, cleared by a snapshot showing our inputs reach the server in time
     * again: just after a stall it is still running ticks without them (or has skipped them).
     */
    private silenced = false;
    /**
     * Until when inputs we have sent may still reach the server late: one round trip after
     * a snapshot said one did (they are sent in order, so the rest are on their way).
     */
    private lateUntil = 0;
    lastLead = 0;
    maxError = 0;
    /** Worst angle error at a snapshot, binary units (Predictor.lastAngleError). */
    maxAngleError = 0;
    /** The world's asteroid field, from Welcome's seed (the same one every client builds). */
    field: AsteroidField | undefined;
    /** Who leads, by the server's last Leader message (id 0: nobody). */
    leader: Leader = { id: 0, name: '' };
    /**
     * Names from the last few Leader messages, by id. A Leader message arrives just before the
     * snapshot that names its leader, so for a moment the latest snapshot still names the one before.
     */
    private readonly leaderNames = new Map<number, string>();
    /** Ticks the server says our own ship died on, from Died: what tests check predictions against. */
    readonly serverDeaths: number[] = [];
    /** Other ships' deaths not yet reached by the interp tick, oldest first. */
    private readonly pendingDeaths: Died[] = [];
    /**
     * The ships locking us, by id: the tick each lock began. That is the tick of the first
     * snapshot to say so, exactly: the server starts a lock on a snapshot tick and that tick's
     * snapshot carries it (a ship within lock range is always in view).
     */
    readonly threats = new Map<number, { since: number; locked: boolean }>();
    /** Shots heard of and not yet taken by the drawing (`takeShots`), oldest first. */
    private readonly shots: Shot[] = [];
    /** Rock breaks heard of and not yet taken by the drawing (`takeBreaks`), oldest first. */
    private readonly breaks: RockBreak[] = [];
    /** Missiles as the snapshots show them, behind (the interp tick). */
    readonly missileTracks = new MissileTracks();
    /** The missiles drawn this frame (`frame`). */
    readonly missiles: DrawnMissile[] = [];
    /** Missile ends the drawing hasn't taken yet (`takeBursts`). */
    private readonly bursts: MissileBurst[] = [];
    /** Missiles already shown ending, so none bursts twice. */
    private readonly burst = new Set<number>();
    /** The deaths a missile caused us, for tests: the tick (the server's, from MissileGone) and the missile. */
    readonly missileDeaths: Array<{ tick: number; id: number }> = [];

    /** `asteroidCount` is for tests (an empty sky); it must match the server's. */
    constructor(send: (seq: number, tick: number, bits: InputBits) => void, private readonly asteroidCount?: number) {
        this.predictor = new Predictor(send);
    }

    onWelcome(w: Welcome, helloRttMs: number, nowMs: number): void {
        this.welcome = w;
        if (this.field?.seed !== w.seed) this.field = makeField(w.seed, this.asteroidCount);
        // Prediction's own index: the server's tick, the drawing and prediction never share one.
        this.predictor.setLife(makeNearIndex(this.field), w.you);
        this.clock.start(w.tick, helloRttMs, nowMs);
    }

    onEnter(e: Enter): void {
        if (this.welcome) this.interp.enter(e.id, e.name);
    }

    onLeave(l: Leave): void {
        this.interp.leave(l.id);
    }

    onLeader(l: Leader): void {
        if (!this.welcome) return;
        this.leader = l;
        this.leaderNames.delete(l.id);
        this.leaderNames.set(l.id, l.name);
        if (this.leaderNames.size > 4) this.leaderNames.delete(this.leaderNames.keys().next().value!);
    }

    /**
     * A bolt was fired. One that strikes us lands on our ship on its landTick: prediction steps it
     * there, as the server will. The drawing takes every shot (`takeShots`).
     */
    onShot(shot: Shot): void {
        if (!this.welcome) return;
        if (shot.result === ShotResult.Ship && shot.struck === this.welcome.you) {
            this.predictor.addEffect(shot.landTick, { kind: EffectKind.Bolt, value: shot.shooter });
        }
        this.shots.push(shot);
        if (this.shots.length > 64) this.shots.shift();
    }

    /**
     * Rocks break on the ticks given. Into the field at once (prediction and drawing both read it), and
     * if we already predicted past one of those ticks, prediction steps from there again.
     */
    onRockBroken(list: RockBreak[]): void {
        if (!this.welcome || !this.field) return;
        let earliest = Infinity;
        for (const b of list) {
            if (b.index >= this.field.count) continue;
            breakRock(this.field, b.index, b.tick);
            earliest = Math.min(earliest, b.tick);
            this.breaks.push(b);
        }
        if (this.breaks.length > 256) this.breaks.splice(0, this.breaks.length - 256);
        if (earliest !== Infinity) this.predictor.heard(earliest);
    }

    /** Something lands on our own ship on `e.tick` (a kill's points, an upgrade). */
    onEffect(e: EffectAt): void {
        if (!this.welcome) return;
        this.predictor.addEffect(e.tick, { kind: e.kind, value: e.value });
    }

    /**
     * A missile ended. One that hit us kills us on the next tick: if prediction didn't see it coming
     * (another ship's flight we couldn't know, deaths held) this is the news, as a late Pierce.
     */
    onMissileGone(g: MissileGone): void {
        if (!this.welcome) return;
        this.missileTracks.ended(g);
        if (g.why === MissileEnd.Ship && g.struck === this.welcome.you) {
            this.missileDeaths.push({ tick: g.tick + 1, id: g.id });
            if (this.missileDeaths.length > 64) this.missileDeaths.shift();
            this.predictor.addEffect(g.tick + 1, { kind: EffectKind.Pierce, value: g.shooter });
        }
    }

    /**
     * The missile's HUD numbers at predicted tick `tick` (see MissileHud); `own` is where our ship is
     * drawn, to pick the nearest missile chasing us.
     */
    missileHud(tick: number, own: { x: number; y: number }): MissileHud {
        const ready = this.latest?.missileReady ?? 0;
        let inbound: MissileHud['inbound'];
        let best = Infinity;
        const you = this.welcome?.you;
        for (const m of this.missiles) {
            if (!m.chasingUs && m.target !== you) continue;
            const d = (m.x - own.x) ** 2 + (m.y - own.y) ** 2;
            if (d < best) {
                best = d;
                inbound = { id: m.id, x: m.x, y: m.y, shooter: m.shooter };
            }
        }
        return { left: Math.max(0, (ready - tick) / TICK_RATE), cooldown: MISSILE_COOLDOWN_TICKS / TICK_RATE, inbound };
    }

    /** Hand every missile end the drawing reached since the last call to `visit`. */
    takeBursts(visit: (b: MissileBurst) => void): void {
        for (const b of this.bursts.splice(0)) visit(b);
    }

    /** Hand every shot heard of since the last call to `visit`, oldest first. */
    takeShots(visit: (s: Shot) => void): void {
        for (const s of this.shots.splice(0)) visit(s);
    }

    /** Hand every rock break heard of since the last call to `visit`, oldest first. */
    takeBreaks(visit: (b: RockBreak) => void): void {
        for (const b of this.breaks.splice(0)) visit(b);
    }

    /** A ship died. Ours is predicted already; another's waits until it is drawn at that tick. */
    onDied(d: Died): void {
        if (!this.welcome) return;
        if (d.id === this.welcome.you) {
            this.serverDeaths.push(d.tick);
            if (this.serverDeaths.length > 256) this.serverDeaths.shift();
        } else {
            this.pendingDeaths.push(d);
        }
    }

    /**
     * Call `visit` for each other ship's death the interp tick has now reached, once each.
     * Died can come before the snapshot that has the ship dead; until that is in the ship's
     * track, drawing past its newest snapshot holds it alive there, so the death waits for
     * it (at most DEATH_WAIT_TICKS), and the explosion never plays over a ship still drawn.
     */
    takeDeaths(interpTick: number, visit: (d: Died) => void): void {
        while (this.pendingDeaths.length) {
            const d = this.pendingDeaths[0];
            if (d.tick > interpTick) return;
            const track = this.interp.get(d.id);
            if (track && track.newestTick < d.tick && interpTick < d.tick + DEATH_WAIT_TICKS) return;
            visit(this.pendingDeaths.shift()!);
        }
    }

    /** The leader's name, id and score as the HUD should show them, or undefined while nobody leads. */
    leaderNow(): { id: number; name: string; score: number } | undefined {
        const snap = this.latest;
        if (!snap || snap.leaderId === 0) return undefined;
        const you = this.welcome?.you;
        // Our own score is predicted, so if we lead show that rather than the server's older count.
        // (0 once we're predicted dead, rather than the server's last count from before.)
        const score = snap.leaderId === you ? this.predictor.state.score : snap.leaderScore;
        const name = this.leaderNames.get(snap.leaderId) ?? '';
        return { id: snap.leaderId, name, score };
    }

    onSnapshot(snap: Snapshot, nowMs: number): void {
        if (!this.welcome) return;
        this.latest = snap;
        this.lastSnapshotAt = nowMs;
        for (const o of snap.others) this.interp.add(o.id, snap.tick, o.ship);
        this.missileTracks.add(snap.tick, snap.missiles);
        this.noteContested(snap);
        this.noteThreats(snap);
        this.overdue = this.predictor.overdue(snap);
        if (snap.inputLead !== NO_INPUT_LEAD && snap.inputLead > 0) this.silenced = false;
        if (snap.inputLead !== NO_INPUT_LEAD) {
            this.lastLead = snap.inputLead;
            if (snap.inputLead <= 0) {
                this.lateInputs++;
                this.lateUntil = nowMs + this.clock.rttMs + 2 * SNAPSHOT_MS;
                this.unsettledUntil = nowMs + UNSETTLED_MS;
            }
        }
        this.holdDeaths(nowMs);
        const before = this.clock.tick;
        if (this.clock.onSnapshot(snap, this.predictor.seq, nowMs)) {
            this.unsettledUntil = nowMs + UNSETTLED_MS;
            // Jumped back: inputs sent for ticks past the new clock were most likely
            // dropped as too early, so send those ticks again.
            if (this.clock.tick < before) this.predictor.unsendAfter(Math.floor(this.clock.tick));
            this.predictor.reset(snap);
        } else {
            this.predictor.onSnapshot(snap);
        }
        this.maxError = Math.max(this.maxError, this.predictor.lastError);
        this.maxAngleError = Math.max(this.maxAngleError, this.predictor.lastAngleError);
    }

    /** Mark the missiles chasing us that another ship is near the path of (see MISSILE_CONTEST_RANGE). Once marked, for good. */
    private noteContested(snap: Snapshot): void {
        const { contested } = this.predictor;
        const you = this.welcome!.you;
        for (const id of contested) if (!snap.missiles.some((m) => m.id === id)) contested.delete(id);
        const r2 = MISSILE_CONTEST_RANGE * MISSILE_CONTEST_RANGE;
        for (const m of snap.missiles) {
            if (m.target !== you || contested.has(m.id)) continue;
            for (const o of snap.others) {
                if (o.id === m.shooter || !o.ship.alive || o.ship.shielded) continue;
                if (segmentDist2(o.ship.x, o.ship.y, m.x, m.y, snap.you.x, snap.you.y) <= r2) {
                    contested.add(m.id);
                    break;
                }
            }
        }
    }

    private noteThreats(snap: Snapshot): void {
        const { threats } = this;
        for (const id of threats.keys()) {
            if (!snap.others.some((o) => o.id === id && o.threat)) threats.delete(id);
        }
        for (const o of snap.others) {
            if (!o.threat) continue;
            const known = threats.get(o.id);
            const locked = o.threat === Threat.Locked;
            // Met already locked (we just joined): it began at least LOCK_TICKS ago.
            if (!known) threats.set(o.id, { since: locked ? snap.tick - LOCK_TICKS : snap.tick, locked });
            else known.locked = locked;
        }
    }

    /**
     * Hold predicted deaths from a silence until our inputs reach the server in time again,
     * while a snapshot has passed the tick of an input we sent without applying it, and for a round trip after
     * one arrived late (mostly just after joining, while the clock settles): the server is
     * running ticks without them (or skipping them, after a stall), so a death we predict
     * may not happen there.
     */
    private holdDeaths(nowMs: number): void {
        if (this.lastSnapshotAt > 0 && nowMs - this.lastSnapshotAt > SILENT_MS) this.silenced = true;
        this.predictor.deathsHeld = this.silenced || this.overdue || nowMs < this.lateUntil;
        // Only an input arriving in time ends a silence, so while silenced keep sending one (up to the cap).
        this.predictor.sendEveryTick = this.silenced;
        if (this.silenced) this.unsettledUntil = nowMs + UNSETTLED_MS;
        this.predictor.fastHeartbeat = nowMs < this.unsettledUntil;
    }

    /**
     * One animation frame at `nowMs` (`dtMs` since the last one) under `bits`. Fills
     * `pose`; returns false until the first snapshot.
     */
    frame(nowMs: number, dtMs: number, bits: InputBits, pose: Pose): boolean {
        if (!this.latest) return false;
        const { clock, predictor } = this;
        clock.advanceTo(nowMs);
        this.holdDeaths(nowMs);
        this.interp.update(clock.interpTick(nowMs));
        const target = Math.floor(clock.tick);
        if (!predictor.started || target - predictor.tick > MAX_CATCH_UP_TICKS) predictor.reset(this.latest);
        predictor.nowMs = nowMs;
        predictor.advanceTo(target, bits);
        predictor.pose(clock.tick - target, bits, dtMs, pose);
        this.poseMissiles(clock.interpTick(nowMs), clock.currentTick(), pose);
        return true;
    }

    /**
     * Where to draw each missile this frame (`missiles`), and the ends reached (`takeBursts`). One
     * chasing us comes from prediction, at a tick that moves from `interpTick` at launch to our own
     * (`tick`) over MISSILE_BLEND_TICKS; when prediction ends it (it hit us, or a rock), it bursts there.
     * Every other is drawn behind, at `interpTick`, and bursts when that reaches its end: by the rock it
     * hit as drawn now (rocks are drawn at our tick), or where it ended.
     */
    private poseMissiles(interpTick: number, tick: number, own: Pose): void {
        const { predictor, missiles, burst } = this;
        const before = new Map(missiles.map((m) => [m.id, m]));
        missiles.length = 0;
        const chasing = new Set<number>();
        for (const m of predictor.missiles) {
            chasing.add(m.id);
            // How near it really is, as our ship is drawn: smooth from frame to frame, unlike the last tick stepped.
            const real = this.predictedMissileAt(m.id, tick) ?? m;
            const near = (MISSILE_BLEND_FAR - Math.hypot(real.x - own.x, real.y - own.y)) / (MISSILE_BLEND_FAR - MISSILE_BLEND_NEAR);
            const u = Math.max(0, Math.min(1, Math.max(near, (interpTick - m.born) / MISSILE_BLEND_TICKS)));
            const k = u * u * (3 - 2 * u);
            const d = interpTick + (tick - interpTick) * k;
            const at = this.predictedMissileAt(m.id, d) ?? this.trackedMissileAt(m.id, d);
            if (at) missiles.push({ id: m.id, shooter: m.shooter, target: m.target, ...at, chasingUs: true });
        }
        for (const [id, was] of before) {
            // Chasing us last frame and not now: prediction ended it (or a snapshot said it was gone),
            // unless it is now contested, and drawn behind instead.
            if (was.chasingUs && !chasing.has(id) && !burst.has(id) && !predictor.contested.has(id)) {
                const end = this.missileTracks.get(id)?.end;
                this.addBurst(id, was.target, was.x, was.y, end?.why ?? predictor.missileEnds.get(id) ?? MissileEnd.Ship);
            }
        }
        this.missileTracks.update(interpTick, (t) => {
            if (chasing.has(t.id) || burst.has(t.id) || !t.end) return;
            let { x, y } = t.end;
            if (t.end.why === MissileEnd.Rock && this.field && t.end.struck < this.field.count) {
                const p = { x: 0, y: 0 };
                asteroidAt(this.field, t.end.struck, tick, p);
                x = p.x;
                y = p.y;
            }
            this.addBurst(t.id, t.target, x, y, t.end.why);
        });
        for (const t of this.missileTracks.values()) {
            if (chasing.has(t.id) || burst.has(t.id) || !t.drawn) continue;
            missiles.push({ id: t.id, shooter: t.shooter, target: t.target, x: t.pose.x, y: t.pose.y, angle: t.pose.angle, chasingUs: false });
        }
    }

    private addBurst(id: number, target: number, x: number, y: number, why: MissileEnd): void {
        this.burst.add(id);
        // Ids come round again after 65,535 missiles; keep only the recent ones.
        if (this.burst.size > 256) this.burst.delete(this.burst.values().next().value!);
        this.bursts.push({ id, target, x, y, why });
        if (this.bursts.length > 64) this.bursts.shift();
    }

    /** A predicted missile at fractional tick `d`, between the predicted ticks around it (or flying on past the last). */
    private predictedMissileAt(id: number, d: number): { x: number; y: number; angle: number } | undefined {
        const t0 = Math.floor(d);
        const a = find(this.predictor.missilesAt(t0), id);
        if (!a) return undefined;
        const b = find(this.predictor.missilesAt(t0 + 1), id);
        const u = d - t0;
        if (b) return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, angle: a.angle + angleDelta(b.angle, a.angle) * u };
        return { x: a.x + cosA(a.angle) * MISSILE_SPEED * u, y: a.y + sinA(a.angle) * MISSILE_SPEED * u, angle: a.angle };
    }

    private trackedMissileAt(id: number, d: number): { x: number; y: number; angle: number } | undefined {
        const t = this.missileTracks.get(id);
        if (!t) return undefined;
        t.sample(d);
        return t.drawn ? { x: t.pose.x, y: t.pose.y, angle: t.pose.angle } : undefined;
    }
}

function find(list: readonly MissileState[] | undefined, id: number): MissileState | undefined {
    if (!list) return undefined;
    for (const m of list) if (m.id === id) return m;
    return undefined;
}

/** Squared distance from (px, py) to the segment from (ax, ay) to (bx, by). */
function segmentDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let u = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    u = Math.max(0, Math.min(1, u));
    const ex = px - ax - u * dx;
    const ey = py - ay - u * dy;
    return ex * ex + ey * ey;
}
