import {
    EffectKind, LOCK_TICKS, NO_INPUT_LEAD, SNAPSHOT_EVERY, ShotResult, TICK_MS, TOP_ROWS, Threat, breakRock, makeField, makeNearIndex,
    type AsteroidField, type Died, type Drop, type DropTaken, type EffectAt, type Enter, type InputBits, type Leave, type RockBreak, type Shot,
    type Snapshot, type Top, type Welcome,
} from '@stroids/shared';
import { Interpolator } from '../interp/Interpolator';
import { ServerClock } from './ServerClock';
import { Predictor, type Pose } from '../predict/Predictor';

/** Further behind than this (a background tab) and prediction restarts from the server. */
const MAX_CATCH_UP_TICKS = 30;
/** Names kept from Top messages: the last four sets of three. */
const TOP_NAMES_KEPT = 12;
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
    /** Our own name, for our row in `topNow` when we are outside the top 3 (the server's Top never names us then). */
    ownName = '';
    /**
     * Names from the last few Top messages, by id, oldest first. A Top message arrives just before
     * the snapshot that names its ships, so for a moment the latest snapshot still names the set before.
     */
    private readonly topNames = new Map<number, string>();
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
    /**
     * How many ticks behind the predicted tick other ships are drawn, as of the last frame: the
     * predicted tick less the interp tick. Every input carries it, so the server tests our lock
     * targets where we saw them (#88).
     */
    viewLag = 0;
    /** Shots heard of and not yet taken by the drawing (`takeShots`), oldest first. */
    private readonly shots: Shot[] = [];
    /** Rock breaks heard of and not yet taken by the drawing (`takeBreaks`), oldest first. */
    private readonly breaks: RockBreak[] = [];
    /** The drops lying about, by id: told by the server, gone when taken or expired (#77). */
    readonly drops = new Map<number, Drop>();
    /** Drops taken, heard of and not yet taken by the drawing (`takeTaken`), oldest first. */
    private readonly taken: Array<{ drop: Drop; ship: number; tick: number }> = [];

    /**
     * `send` puts one input on the wire, with `viewLag` (see the field). `asteroidCount` is for
     * tests (an empty sky); it must match the server's.
     */
    constructor(send: (seq: number, tick: number, bits: InputBits, viewLag: number) => void, private readonly asteroidCount?: number) {
        this.predictor = new Predictor((seq, tick, bits) => send(seq, tick, bits, this.viewLag));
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

    onTop(t: Top): void {
        if (!this.welcome) return;
        for (const e of t.entries) {
            this.topNames.delete(e.id);
            this.topNames.set(e.id, e.name);
        }
        while (this.topNames.size > TOP_NAMES_KEPT) this.topNames.delete(this.topNames.keys().next().value!);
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
     * Drops were announced: one just decided, or after Welcome the list of those still there. A drop
     * is told before its open tick, so we hold it until our own tick gets there (DropsView draws it then).
     */
    onDrops(list: Drop[]): void {
        if (!this.welcome) return;
        for (const d of list) this.drops.set(d.id, d);
    }

    /**
     * Ship `t.ship` took drop `t.id` on `t.tick`: it is gone from the ground. If it was ours the upgrade
     * lands on 15 ticks later and arrives as an Effect (`onEffect`); this is for drawing the drop fly there.
     */
    onDropTaken(t: DropTaken): void {
        if (!this.welcome) return;
        const drop = this.drops.get(t.id);
        if (!drop) return;
        this.drops.delete(t.id);
        this.taken.push({ drop, ship: t.ship, tick: t.tick });
        if (this.taken.length > 64) this.taken.shift();
    }

    /** Hand every drop taken since the last call to `visit`, oldest first. */
    takeTaken(visit: (t: { drop: Drop; ship: number; tick: number }) => void): void {
        for (const t of this.taken.splice(0)) visit(t);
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

    /**
     * The top rows as the HUD should show them, best first, then our own row when we rank below the
     * top 3. Our own score is predicted, not the server's older count (0 once we're predicted dead).
     * A row whose name we haven't heard is left out: a snapshot never gets ahead of its Top, but
     * it may lag behind it.
     */
    topNow(): { rank: number; id: number; name: string; score: number; you: boolean }[] {
        const snap = this.latest;
        const rows: { rank: number; id: number; name: string; score: number; you: boolean }[] = [];
        if (!snap) return rows;
        const you = this.welcome?.you;
        snap.top.forEach((r, i) => {
            const name = this.topNames.get(r.id);
            if (name === undefined) return;
            const isYou = r.id === you;
            rows.push({ rank: i + 1, id: r.id, name, score: isYou ? this.predictor.state.score : r.score, you: isYou });
        });
        if (snap.yourRank > TOP_ROWS && you !== undefined) {
            rows.push({ rank: snap.yourRank, id: you, name: this.ownName, score: this.predictor.state.score, you: true });
        }
        return rows;
    }

    onSnapshot(snap: Snapshot, nowMs: number): void {
        if (!this.welcome) return;
        this.latest = snap;
        this.lastSnapshotAt = nowMs;
        for (const o of snap.others) this.interp.add(o.id, snap.tick, o.ship);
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
        const interpTick = clock.interpTick(nowMs);
        this.interp.update(interpTick);
        this.viewLag = Math.max(0, clock.tick - interpTick);
        const target = Math.floor(clock.tick);
        for (const [id, d] of this.drops) if (d.expiryTick < target) this.drops.delete(id);
        if (!predictor.started || target - predictor.tick > MAX_CATCH_UP_TICKS) predictor.reset(this.latest);
        predictor.nowMs = nowMs;
        predictor.advanceTo(target, bits);
        predictor.pose(clock.tick - target, bits, dtMs, pose);
        return true;
    }
}
