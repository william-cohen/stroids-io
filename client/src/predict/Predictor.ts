import {
    EffectKind, INPUT_THRUST, LifeEvent, MISSILE_LIFE_TICKS, MissileEnd, NO_EFFECTS, TICK_RATE, angleDelta, copyMissile, copyShip, createShip,
    moveMissile, outsideWalls, sameLoadout, sameShip, steerMissile, stepPlayer, stepShip, sweepRocks, sweepShip,
    type Effect, type InputBits, type MissileState, type NearIndex, type RockContact, type ShipState, type Snapshot,
} from '@stroids/shared';

/** Ticks of history kept: covers a round trip of up to about 4 s. */
const RING = 128;
const RING_MASK = RING - 1;
/** The render offset left by a correction halves about every 70 ms (1/e in 100 ms). */
const SMOOTH_MS = 100;

interface Frame {
    tick: number;
    seq: number;
    bits: InputBits;
    /** The predicted state after stepping this tick. */
    state: ShipState;
    /** The missiles chasing us, as predicted after this tick (see `stepMissiles`). */
    missiles: MissileState[];
    /** The shooter of a missile predicted to hit us this tick (its Pierce lands on the next), or 0. */
    pierce: number;
}

function copyMissiles(from: readonly MissileState[], to: MissileState[]): MissileState[] {
    while (to.length > from.length) to.pop();
    for (let i = 0; i < from.length; i++) {
        if (i < to.length) copyMissile(from[i], to[i]);
        else to.push(copyMissile(from[i], { ...from[i] }));
    }
    return to;
}

function sameMissiles(a: readonly MissileState[], b: readonly MissileState[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const p = a[i];
        const q = b[i];
        if (p.id !== q.id || p.x !== q.x || p.y !== q.y || p.angle !== q.angle || p.target !== q.target || p.born !== q.born || p.shooter !== q.shooter) return false;
    }
    return true;
}

/** Where to draw the local ship this frame. Angle is in binary units, fractional. */
export interface Pose {
    x: number; y: number; angle: number; thrusting: boolean; alive: boolean; shielded: boolean;
    /** Shielded and the first thrust has come (so the shield is running out): blink faster. */
    lingering?: boolean;
    /** Owns the shield bubble, and the tick it is back up on (#78). */
    bubble?: boolean;
    bubbleReadyTick?: number;
}

/**
 * Inputs go out only when the keys change, at most SEND_RATE a second (a token a send,
 * refilled at SEND_RATE/s up to SEND_BURST), and at least every HEARTBEAT_TICKS (2 s) so
 * the server's idle timeout and the clock's feedback keep going. Cloudflare bills each
 * incoming message; the server repeats the last input on ticks with none.
 */
export const SEND_RATE = 15;
export const SEND_BURST = 4;
export const HEARTBEAT_TICKS = 2 * TICK_RATE;
/** While the clock is unsettled (Session.unsettled), the heartbeat comes this often, for feedback. */
export const FAST_HEARTBEAT_TICKS = 4;
/** Sends remembered by seq (a power of two), to know the bits of whatever input the server says it applied. */
const SENT_LOG = 256;
/** Unconfirmed inputs remembered at most (a long silence at 15/s); the oldest go first. */
const IN_FLIGHT_CAP = 256;

/** An input sent for a tick no snapshot has reached yet. */
interface Sent { seq: number; tick: number; bits: InputBits }

/** Deaths kept for tests: the ticks the predictor first saw the ship die on. */
const DEATHS_KEPT = 256;

function keep(list: number[], tick: number): void {
    list.push(tick);
    if (list.length > DEATHS_KEPT) list.shift();
}

function isDeath(e: LifeEvent): boolean {
    return e === LifeEvent.Died || e === LifeEvent.Killed;
}

/**
 * Client-side prediction for the local ship.
 *
 * Every tick the client steps its own copy of the ship with the shared `stepShip` and records
 * {seq, tick, bits, state} in a ring buffer. When the keys differ from what the server holds
 * it sends them, stamped with that tick (see SEND_RATE); a tick it sends nothing for steps
 * with the bits last sent, as the server's does (it repeats the last input). If the cap holds
 * a change back, the ticks until it goes out step with the old bits too: what the server runs.
 * When a snapshot arrives with the server's state after tick T, the predictor compares
 * it with its own state after T (the prediction error; 0 when alone, since the sim is
 * deterministic), then, if they differ, restarts from the server's state and replays
 * its own inputs for the ticks after T. Ticks follow the server's rule exactly: each tick
 * applies its own input, so a later step at tick T meets the world as it is at T.
 *
 * Effects (#76: a bolt landing on us, a kill's points, an upgrade) are inputs to the step like
 * the keys: the server announces each before its tick, `addEffect` keeps it by tick, and every
 * step and replay of that tick applies it. News of a tick already stepped (an effect, or a rock
 * breaking under a ship we flew there: `heard`) replays from that tick at once.
 *
 * A correction never pops the ship: the jump goes into a render offset that decays over
 * about 100 ms. Drawing interpolates between the last stepped tick and one speculative
 * step ahead under the keys held right now, so a keypress shows on the very next frame
 * even between ticks.
 */
export class Predictor {
    /** The last tick stepped, or -1 before the first snapshot. */
    tick = -1;
    readonly state: ShipState = createShip(0, 0);
    /** World-unit distance between our prediction and the server for the last snapshot. */
    lastError = 0;
    /** And the angle between them, in binary units (4096 a turn): a turn mispredicted shows here, not in lastError. */
    lastAngleError = 0;
    corrections = 0;
    /** Seq of the last input sent. */
    seq = 0;
    /** Inputs sent, for the overlay and tests. */
    messagesSent = 0;
    /** Set by Session while the server is silent: send every tick (up to the cap) to find out when it is back. */
    sendEveryTick = false;
    /** Set by Session while the clock is unsettled: heartbeat every FAST_HEARTBEAT_TICKS. */
    fastHeartbeat = false;
    /** Send on the next new tick even if nothing changed (after a restart: the clock wants feedback). */
    private sendNow = false;
    private sendTokens = SEND_BURST;
    /**
     * The time now (ms, the caller's clock), set by Session before each advance: the send budget
     * refills by time, not by ticks stepped, so a clock that jumps back and steps the same
     * ticks again can't earn more sends.
     */
    nowMs = 0;
    private tokensAt = 0;
    private lastSendTick = -Infinity;
    /** What the server will hold once the inputs sent so far arrive: what a tick sending nothing steps with. */
    private heldBits: InputBits = 0;
    /** The bits of input ackSeq, which the server holds as of the latest snapshot. */
    private ackedBits: InputBits = 0;
    /** Inputs sent for ticks after the latest snapshot's, in the order sent. */
    private readonly inFlight: Sent[] = [];
    /**
     * Inputs sent and not yet applied by the server (seq past the latest ackSeq), whatever was
     * sent since. One whose tick a snapshot has passed was dropped or is stuck on the way.
     */
    private readonly awaited: Sent[] = [];
    private readonly sentSeq = new Int32Array(SENT_LOG).fill(-1);
    private readonly sentBits = new Int32Array(SENT_LOG);
    /**
     * Ticks on which our ship died the first time we stepped them (before any snapshot
     * could correct it): the predicted deaths, newest last, for tests and counters.
     */
    readonly predictedDeaths: number[] = [];
    /**
     * While set, a rock our ship meets doesn't kill it here: it flies on as if under grace,
     * and only the server's word (a snapshot that has it dead) shows the death. Session sets
     * this while the server is silent or our inputs aren't reaching it, when what we predict
     * is likely not what it will run.
     */
    deathsHeld = false;
    /** Ticks a step (first-time or replayed) would have killed our ship, had deaths not been held; for tests. */
    readonly heldDeaths: number[] = [];
    /**
     * Ticks of deaths found late: by a replay for news (an effect, a broken rock) that came after we
     * had stepped its tick. Shown late, not missed; for tests.
     */
    readonly lateDeaths: number[] = [];
    /** Replays for late news (`addEffect`, `heard` of a tick already stepped), for the overlay and tests. */
    lateReplays = 0;
    /** Effects heard of for our own ship, by the tick they land on. */
    private readonly effects = new Map<number, Effect[]>();
    /** Set by `step` when it held a death back. */
    private held = false;
    /**
     * The last tick whose step, first or replayed, held a death back (-1: none since the last
     * unheld replay). Its frame and every later one carry that grace, so once deaths are no longer
     * held the next snapshot replays them, even one that matches: the death may be real.
     */
    private heldTick = -1;
    /** Snapshots whose life (alive, respawn tick, score or grace) differed from our prediction at that tick. */
    lifeMispredictions = 0;
    /**
     * Run the missiles chasing us forward with our ship (#79): from each snapshot's, the same flight
     * the server will give them, since where they go depends only on where we go. They are drawn at
     * our tick, where they really are relative to us, and a hit is predicted on its tick like a rock's
     * (but not while deaths are held). See `seeds`.
     */
    /** Snapshots whose missiles chasing us differed from our prediction at that tick (another ship took one, say). */
    missileMispredictions = 0;
    /** The missiles chasing us after the last tick stepped. */
    readonly missiles: MissileState[] = [];
    /**
     * Missiles chasing us that we don't run forward, by id (Session sets it): another ship is near
     * their path and may take them first, which we can't see ahead. Their hit waits for the server.
     */
    readonly contested = new Set<number>();
    /**
     * How the latest prediction saw each recent missile chasing us end, by id: for the drawing, before the
     * server says. A replay clears the ones it starts from, so an end it undid doesn't linger.
     */
    readonly missileEnds = new Map<number, MissileEnd>();
    private readonly replayMissiles: MissileState[] = [];
    private readonly seedMissiles: MissileState[] = [];
    private readonly rockContact: RockContact = { rock: -1, u: -1 };
    /** Set by `step`: the shooter of a missile that hit us this tick, or 0. */
    private pierce = 0;
    /** The asteroid field and our id, from Welcome; until then the ship only flies. */
    private life: { index: NearIndex; id: number } | undefined;
    /**
     * The highest tick an input was sent for. After a restart the ticks up to here are
     * stepped again but not re-sent: the server already has them, and a second copy
     * would only arrive late and look like a slow clock.
     */
    private sentTick = -1;
    private readonly ring: Frame[] = Array.from({ length: RING }, () => ({ tick: -1, seq: 0, bits: 0, state: createShip(0, 0), missiles: [], pierce: 0 }));
    private readonly scratch: ShipState = createShip(0, 0);
    private readonly ahead: ShipState = createShip(0, 0);
    private readonly before: ShipState = createShip(0, 0);
    private readonly unheld: ShipState = createShip(0, 0);
    private readonly offset = { x: 0, y: 0, angle: 0 };

    constructor(private readonly send: (seq: number, tick: number, bits: InputBits) => void) {}

    /** Predict collisions, deaths and respawns too, against this field index (ours alone) as ship `id`. */
    setLife(index: NearIndex, id: number): void {
        this.life = { index, id };
    }

    get started(): boolean {
        return this.tick >= 0;
    }

    /**
     * An effect lands on our ship on `tick`. Kept by tick for every step and replay of it; if we have
     * stepped that tick already (the news came late), replay from it now.
     */
    addEffect(tick: number, e: Effect): void {
        let list = this.effects.get(tick);
        if (!list) this.effects.set(tick, (list = []));
        list.push(e);
        this.heard(tick);
    }

    /**
     * Something that changes how tick `tick` steps (an effect, a rock broken) is now known: if we have
     * already stepped it, step it and the ticks after again, from the frame before it. That frame is
     * the state after `tick - 1`, which the news doesn't touch. Beyond our history, the next snapshot
     * corrects it.
     */
    heard(tick: number): void {
        if (!this.started || tick > this.tick) return;
        const before = this.frame(tick - 1);
        if (!before) return;
        this.lateReplays++;
        this.replayAfter(tick - 1, before.state, true);
    }

    /** The effects heard of for `tick`. */
    effectsAt(tick: number): readonly Effect[] {
        return this.effects.get(tick) ?? NO_EFFECTS;
    }

    /** Forget effects too old to be stepped again (older than our history before `tick`). */
    private pruneEffects(tick: number): void {
        for (const t of this.effects.keys()) if (t <= tick - RING) this.effects.delete(t);
    }

    /** Start (or restart) from the server's state. Inputs already sent are kept, and effects heard of. */
    reset(snap: Snapshot): void {
        this.pruneEffects(snap.tick);
        copyShip(snap.you, this.state);
        this.tick = snap.tick;
        copyMissiles(this.seeds(snap, undefined), this.missiles);
        this.pierce = 0;
        const f = this.frame(snap.tick);
        this.record(this.tick, f?.seq ?? 0, f?.bits ?? 0);
        this.settle(snap);
        this.heldTick = -1;
        this.offset.x = this.offset.y = this.offset.angle = 0;
        this.sendNow = true;
    }

    /** Step every tick up to and including `target` under `bits`, sending the keys when they change. */
    advanceTo(target: number, bits: InputBits): void {
        while (this.tick < target) {
            const t = ++this.tick;
            const sent = t <= this.sentTick ? this.frame(t) : undefined;
            const prevPierce = this.pierce;
            if (sent) {
                // Already sent: step with what the server has, not what is held now.
                this.step(this.state, sent.bits, t, this.missiles, prevPierce);
                this.record(t, sent.seq, sent.bits);
                continue;
            }
            const use = this.decide(t, bits, t === target);
            this.held = false;
            if (isDeath(this.step(this.state, use, t, this.missiles, prevPierce))) keep(this.predictedDeaths, t);
            else if (this.held) keep(this.heldDeaths, t);
            this.sentTick = Math.max(this.sentTick, t);
            this.record(t, this.seq, use);
        }
    }

    /**
     * Send `bits` for new tick `t` if they are due and the cap allows; return the bits the server will step `t` with.
     * Only the live tick (`live`: the one the clock is at) sends. The ticks stepped to catch up
     * (from the first snapshot's tick, or after a restart) are already past on the server by the time
     * an input stamped for them arrives, so it would drop them as late (#64), and its lead would
     * make the clock jump forward for no reason.
     */
    private decide(t: number, bits: InputBits, live: boolean): InputBits {
        if (this.nowMs > this.tokensAt) {
            this.sendTokens = Math.min(SEND_BURST, this.sendTokens + ((this.nowMs - this.tokensAt) * SEND_RATE) / 1000);
            this.tokensAt = this.nowMs;
        }
        const beat = this.fastHeartbeat ? FAST_HEARTBEAT_TICKS : HEARTBEAT_TICKS;
        const due = bits !== this.heldBits || this.sendNow || this.sendEveryTick || t - this.lastSendTick >= beat;
        if (!live || !due || this.sendTokens < 1) return this.heldBits;
        this.sendTokens--;
        this.sendNow = false;
        this.lastSendTick = t;
        this.heldBits = bits;
        if (this.inFlight.length >= IN_FLIGHT_CAP) this.inFlight.shift();
        if (this.awaited.length >= IN_FLIGHT_CAP) this.awaited.shift();
        const sent = { seq: ++this.seq, tick: t, bits };
        this.inFlight.push(sent);
        this.awaited.push(sent);
        this.sentSeq[sent.seq & (SENT_LOG - 1)] = sent.seq;
        this.sentBits[sent.seq & (SENT_LOG - 1)] = bits;
        this.messagesSent++;
        this.send(this.seq, t, bits);
        return bits;
    }

    /**
     * Whether, as of snapshot `snap`, an input we sent is overdue: its tick has been stepped
     * (it is at or before `snap.tick`) but the server hasn't applied it or anything sent
     * after it (`snap.ackSeq` is older). An input that arrives in time is always applied on its
     * tick, so this is never true on a working link: the input was late, or is stuck on the way.
     */
    overdue(snap: Snapshot): boolean {
        let w = 0;
        let late = false;
        for (const m of this.awaited) {
            if (m.seq <= snap.ackSeq) continue;
            this.awaited[w++] = m;
            if (m.tick <= snap.tick) late = true;
        }
        this.awaited.length = w;
        return late;
    }

    /**
     * Bring the bits of the ticks after `snap` in line with what the server will step. From
     * `snap.tick` it holds the bits of input `ackSeq`, until an input still on its way for a
     * later tick arrives; an input for a tick the snapshot has passed but not applied was
     * dropped (late), so the server isn't holding what we thought, and the next tick sends
     * the keys again. Returns true if any tick's bits changed (it must be stepped again).
     */
    private settle(snap: Snapshot): boolean {
        // Gone: ticks the snapshot has passed, and (World.onInput) any input a later-sent one
        // for an earlier tick has cleared from the server's queue.
        let earliestAfter = Infinity;
        let w = this.inFlight.length;
        for (let i = this.inFlight.length - 1; i >= 0; i--) {
            const m = this.inFlight[i];
            if (m.tick > earliestAfter || m.tick <= snap.tick) continue;
            earliestAfter = m.tick;
            this.inFlight[--w] = m;
        }
        this.inFlight.splice(0, w);
        const slot = snap.ackSeq & (SENT_LOG - 1);
        if (snap.ackSeq === 0) this.ackedBits = 0;
        else if (this.sentSeq[slot] === snap.ackSeq) this.ackedBits = this.sentBits[slot];
        let bits = this.ackedBits;
        let changed = false;
        const last = Math.max(this.tick, this.sentTick);
        for (let t = snap.tick + 1; t <= last; t++) {
            // The server keeps one input a tick: the one with the highest seq.
            let best: Sent | undefined;
            for (const m of this.inFlight) if (m.tick === t && (!best || m.seq > best.seq)) best = m;
            if (best) bits = best.bits;
            const f = this.frame(t);
            if (f && f.bits !== bits) {
                f.bits = bits;
                changed = true;
            }
        }
        this.heldBits = bits;
        return changed;
    }

    /**
     * Treat inputs sent for ticks after `tick` as never sent, so the keys go again. The next
     * input (sent at once) makes the server drop them too, if it has them: a newer input
     * clears the older ones queued for later ticks (World.onInput).
     */
    unsendAfter(tick: number): void {
        this.sentTick = Math.min(this.sentTick, tick);
        let w = 0;
        for (const m of this.inFlight) if (m.tick <= tick) this.inFlight[w++] = m;
        this.inFlight.length = w;
        this.heldBits = w ? this.inFlight[w - 1].bits : this.ackedBits;
        this.sendNow = true;
    }

    /** Reconcile with a snapshot. */
    onSnapshot(snap: Snapshot): void {
        if (!this.started || snap.tick > this.tick) return this.reset(snap);
        const rebitted = this.settle(snap);
        const at = this.frame(snap.tick);
        if (!at) return; // older than our history; nothing to compare
        const p = at.state;
        const s = snap.you;
        this.lastError = Math.hypot(p.x - s.x, p.y - s.y);
        this.lastAngleError = Math.abs(angleDelta(p.angle, s.angle));
        this.pruneEffects(snap.tick);
        const same = sameShip(p, s);
        const unhold = !this.deathsHeld && this.heldTick > snap.tick;
        // The missiles chasing us as the server has them now. A hit on us this tick came already, as
        // news (MissileGone, sent before this snapshot), so the prediction of one is dropped here.
        const seeds = this.seeds(snap, at.missiles);
        const missilesSame = sameMissiles(at.missiles, seeds) && at.pierce === 0;
        if (!missilesSame) {
            // A missile we hadn't heard of is news, not a misprediction; one we ran that differs is.
            if (at.pierce !== 0 || at.missiles.some((m) => !seeds.some((q) => q.id === m.id && sameMissiles([m], [q])))) this.missileMispredictions++;
            copyMissiles(seeds, at.missiles);
            at.pierce = 0;
        }
        if (same && !rebitted && !unhold && missilesSame) return;
        if (!same) {
            if (p.alive !== s.alive || p.respawnTick !== s.respawnTick || p.score !== s.score || p.grace !== s.grace || p.shielded !== s.shielded || p.shieldLinger !== s.shieldLinger || !sameLoadout(p, s)) this.lifeMispredictions++;
            this.corrections++;
        }
        copyShip(s, p);
        if (!this.deathsHeld) this.heldTick = -1;
        // A missile we hadn't run (it was fired close by, and is news) can hit us on a tick we have
        // already stepped: a death this replay finds is then shown late, like other late news.
        this.replayAfter(snap.tick, s, !missilesSame);
    }

    /**
     * The missiles in `snap` to run forward: those chasing us, and any we were already running that
     * lost us (we died) and fly straight on. In the snapshot's order (the server's), into a scratch list.
     */
    private seeds(snap: Snapshot, had: readonly MissileState[] | undefined): MissileState[] {
        const out = this.seedMissiles;
        out.length = 0;
        if (!this.life) return out;
        const you = this.life.id;
        for (const m of snap.missiles) {
            if (this.contested.has(m.id)) continue;
            if (m.target === you || (m.target === 0 && had?.some((h) => h.id === m.id))) out.push(m);
        }
        return out;
    }

    /**
     * Step the recorded frames after `tick` again, starting from `start` (the state after `tick`),
     * and hide the jump from the old prediction in the render offset. `late`: this replay is for news
     * that came late (`heard`), so a death it finds is recorded as late.
     */
    private replayAfter(tick: number, start: ShipState, late: boolean): void {
        const old = copyShip(this.state, this.before);
        const replay = copyShip(start, this.scratch);
        const from = this.frame(tick);
        const ms = copyMissiles(from?.missiles ?? [], this.replayMissiles);
        // How these end is this replay's to say: an end an earlier prediction saw (a hit undone, say) goes.
        for (const m of ms) this.missileEnds.delete(m.id);
        this.pierce = from?.pierce ?? 0;
        for (let t = tick + 1; t <= this.tick; t++) {
            const f = this.frame(t)!;
            const wasAlive = f.state.alive;
            this.held = false;
            const e = this.step(replay, f.bits, t, ms, this.pierce);
            // A death this replay held back is shown late, once the hold ends: count it as held, not missed.
            if (this.held && !this.heldDeaths.includes(t)) keep(this.heldDeaths, t);
            if (late && isDeath(e) && wasAlive) keep(this.lateDeaths, t);
            copyShip(replay, f.state);
            copyMissiles(ms, f.missiles);
            f.pierce = this.pierce;
        }
        copyShip(replay, this.state);
        copyMissiles(ms, this.missiles);
        if (!old.alive || !this.state.alive || old.respawnTick !== this.state.respawnTick) {
            // A death undone or found, or a different spawn: a jump, not a drift to smooth over.
            this.offset.x = this.offset.y = this.offset.angle = 0;
            return;
        }
        this.offset.x += old.x - this.state.x;
        this.offset.y += old.y - this.state.y;
        this.offset.angle += angleDelta(old.angle, this.state.angle);
    }

    /**
     * One tick, by the server's rules: with life once we know the field, else flight alone.
     * While deaths are held, a tick that would kill is stepped again with grace instead.
     */
    private step(s: ShipState, bits: InputBits, t: number, ms: MissileState[], prevPierce: number): LifeEvent {
        if (!this.life) {
            stepShip(s, bits);
            this.pierce = 0;
            return LifeEvent.None;
        }
        const { index, id } = this.life;
        let effects = this.effects.get(t) ?? NO_EFFECTS;
        // A missile we predict hit us last tick lands now, as the server's Pierce will. Not while deaths
        // are held: then our flight, and so the missile's, may not be what the server runs.
        if (prevPierce && !this.deathsHeld) effects = [...effects, { kind: EffectKind.Pierce, value: prevPierce }];
        let e: LifeEvent;
        if (!this.deathsHeld) e = stepPlayer(s, bits, t, index, id, effects);
        else {
            copyShip(s, this.unheld);
            e = stepPlayer(s, bits, t, index, id, effects);
            // Only a rock's death is held. A hit (Killed) is the server's own word, so it stands.
            if (e === LifeEvent.Died) {
                copyShip(this.unheld, s);
                this.held = true;
                this.heldTick = Math.max(this.heldTick, t);
                s.grace = true;
                e = stepPlayer(s, bits, t, index, id, effects);
            }
        }
        this.pierce = this.stepMissiles(s, t, ms);
        return e;
    }

    /**
     * Fly the missiles chasing us through tick `t`, after our ship (`s`) has, by the server's rule
     * (worker/src/Missiles.ts): one whose target is dead loses it, then each turns toward us, flies,
     * and ends at the first of our ship or a rock its flight touched, or at the walls or the end of its
     * life. Other ships are the one thing we can't see ahead: one that takes a missile shows in the next
     * snapshot. Returns the lowest shooter of a missile that hit us, or 0.
     */
    private stepMissiles(s: ShipState, t: number, ms: MissileState[]): number {
        if (!ms.length) return 0;
        const { index, id } = this.life!;
        let pierce = 0;
        let w = 0;
        for (let i = 0; i < ms.length; i++) {
            const m = ms[i];
            if (m.born >= t) {
                ms[w++] = m;
                continue;
            }
            if (m.target === id && !s.alive) m.target = 0;
            if (m.target === id) steerMissile(m, s.x, s.y);
            const px = m.x;
            const py = m.y;
            moveMissile(m);
            const shipU = s.alive && !s.shielded && m.shooter !== id ? sweepShip(px, py, m, s) : -1;
            const rock = sweepRocks(index, t, px, py, m, this.rockContact);
            if (rock.rock >= 0 && (shipU < 0 || rock.u <= shipU)) {
                this.ended(m.id, MissileEnd.Rock);
                continue;
            }
            if (shipU >= 0) {
                if (!pierce || m.shooter < pierce) pierce = m.shooter;
                this.ended(m.id, MissileEnd.Ship);
                continue;
            }
            if (outsideWalls(m.x, m.y)) {
                this.ended(m.id, MissileEnd.Wall);
                continue;
            }
            if (t - m.born >= MISSILE_LIFE_TICKS) {
                this.ended(m.id, MissileEnd.Expired);
                continue;
            }
            ms[w++] = m;
        }
        // Ended ones are dropped from the list; their objects are reused by the next copy.
        ms.length = w;
        return pierce;
    }

    private ended(id: number, why: MissileEnd): void {
        const ends = this.missileEnds;
        ends.delete(id);
        ends.set(id, why);
        if (ends.size > 64) ends.delete(ends.keys().next().value!);
    }

    /** The shooter of a missile predicted to hit us on `tick` (its Pierce lands on the next), or 0. */
    pierceAt(tick: number): number {
        return this.frame(tick)?.pierce ?? 0;
    }

    /** The missiles chasing us as predicted after `tick` (one we have stepped), or undefined. */
    missilesAt(tick: number): readonly MissileState[] | undefined {
        return this.frame(tick)?.missiles;
    }

    /**
     * The pose to draw, `alpha` (0..1) of the way from the last stepped tick to the next,
     * under the keys held now. `dtMs` since the last frame decays the correction offset.
     */
    pose(alpha: number, liveBits: InputBits, dtMs: number, out: Pose): Pose {
        const decay = Math.exp(-dtMs / SMOOTH_MS);
        this.offset.x *= decay;
        this.offset.y *= decay;
        this.offset.angle *= decay;

        const s = this.state;
        out.alive = s.alive;
        // The first thrust starts the linger on the next tick; show that at once.
        out.shielded = s.shielded;
        out.lingering = s.shielded && (s.shieldLinger > 0 || (liveBits & INPUT_THRUST) !== 0);
        out.bubble = s.bubble;
        out.bubbleReadyTick = s.bubbleReadyTick;
        if (!s.alive) {
            out.x = s.x;
            out.y = s.y;
            out.angle = s.angle;
            out.thrusting = false;
            return out;
        }
        // Flight only: the speculative step is for drawing, and a hit shows on the real tick.
        const a = copyShip(this.state, this.ahead);
        stepShip(a, liveBits);
        out.x = s.x + (a.x - s.x) * alpha + this.offset.x;
        out.y = s.y + (a.y - s.y) * alpha + this.offset.y;
        out.angle = s.angle + angleDelta(a.angle, s.angle) * alpha + this.offset.angle;
        out.thrusting = a.thrusting;
        return out;
    }

    /** Render offset still to decay, for the debug overlay. */
    offsetSize(): number {
        return Math.hypot(this.offset.x, this.offset.y);
    }

    private frame(tick: number): Frame | undefined {
        const f = this.ring[tick & RING_MASK];
        return f.tick === tick ? f : undefined;
    }

    private record(tick: number, seq: number, bits: InputBits): void {
        const f = this.ring[tick & RING_MASK];
        f.tick = tick;
        f.seq = seq;
        f.bits = bits;
        copyShip(this.state, f.state);
        copyMissiles(this.missiles, f.missiles);
        f.pierce = this.pierce;
    }
}
