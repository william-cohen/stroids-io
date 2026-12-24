import {
    INPUT_THRUST, LifeEvent, angleDelta, copyShip, createShip, sameShip, stepPlayer, stepShip,
    type InputBits, type NearIndex, type ShipState, type Snapshot,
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
}

/** Where to draw the local ship this frame. Angle is in binary units, fractional. */
export interface Pose {
    x: number; y: number; angle: number; thrusting: boolean; alive: boolean; shielded: boolean;
    /** Shielded and the first thrust has come (so the shield is running out): blink faster. */
    lingering?: boolean;
}

/** Deaths kept for tests: the ticks the predictor first saw the ship die on. */
const DEATHS_KEPT = 256;

function keep(list: number[], tick: number): void {
    list.push(tick);
    if (list.length > DEATHS_KEPT) list.shift();
}

/**
 * Client-side prediction for the local ship.
 *
 * Every tick the client steps its own copy of the ship with the shared `stepShip`, records
 * {seq, tick, bits, state} in a ring buffer and sends the input stamped with that tick.
 * When a snapshot arrives with the server's state after tick T, the predictor compares
 * it with its own state after T (the prediction error; 0 when alone, since the sim is
 * deterministic), then, if they differ, restarts from the server's state and replays
 * its own inputs for the ticks after T. Ticks follow the server's rule exactly: each tick
 * applies its own input, so a later step at tick T meets the world as it is at T.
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
    corrections = 0;
    /** Seq of the last input sent. */
    seq = 0;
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
    /** Ticks a first-time step would have killed our ship, had deaths not been held; for tests. */
    readonly heldDeaths: number[] = [];
    /** Set by `step` when it held a death back. */
    private held = false;
    /** Snapshots whose life (alive, respawn tick, score or grace) differed from our prediction at that tick. */
    lifeMispredictions = 0;
    /** The asteroid field and our id, from Welcome; until then the ship only flies. */
    private life: { index: NearIndex; id: number } | undefined;
    /**
     * The highest tick an input was sent for. After a restart the ticks up to here are
     * stepped again but not re-sent: the server already has them, and a second copy
     * would only arrive late and look like a slow clock.
     */
    private sentTick = -1;
    private readonly ring: Frame[] = Array.from({ length: RING }, () => ({ tick: -1, seq: 0, bits: 0, state: createShip(0, 0) }));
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

    /** Start (or restart) from the server's state. Inputs already sent are kept. */
    reset(snap: Snapshot): void {
        copyShip(snap.you, this.state);
        this.tick = snap.tick;
        const f = this.frame(snap.tick);
        this.record(this.tick, f?.seq ?? 0, f?.bits ?? 0);
        this.offset.x = this.offset.y = this.offset.angle = 0;
    }

    /** Step every tick up to and including `target` under `bits`, sending each input. */
    advanceTo(target: number, bits: InputBits): void {
        while (this.tick < target) {
            const t = ++this.tick;
            const sent = t <= this.sentTick ? this.frame(t) : undefined;
            if (sent) {
                // Already sent: step with what the server has, not what is held now.
                this.step(this.state, sent.bits, t);
                this.record(t, sent.seq, sent.bits);
                continue;
            }
            this.held = false;
            if (this.step(this.state, bits, t) === LifeEvent.Died) keep(this.predictedDeaths, t);
            else if (this.held) keep(this.heldDeaths, t);
            this.sentTick = Math.max(this.sentTick, t);
            this.send(++this.seq, t, bits);
            this.record(t, this.seq, bits);
        }
    }

    /** Treat inputs sent for ticks after `tick` as never sent, so they are sent again. */
    unsendAfter(tick: number): void {
        this.sentTick = Math.min(this.sentTick, tick);
    }

    /** Reconcile with a snapshot. */
    onSnapshot(snap: Snapshot): void {
        if (!this.started || snap.tick > this.tick) return this.reset(snap);
        const at = this.frame(snap.tick);
        if (!at) return; // older than our history; nothing to compare
        const p = at.state;
        const s = snap.you;
        this.lastError = Math.hypot(p.x - s.x, p.y - s.y);
        if (sameShip(p, s)) return;
        if (p.alive !== s.alive || p.respawnTick !== s.respawnTick || p.score !== s.score || p.grace !== s.grace || p.shielded !== s.shielded || p.shieldLinger !== s.shieldLinger) this.lifeMispredictions++;

        this.corrections++;
        const old = copyShip(this.state, this.before);
        copyShip(s, p);
        const replay = copyShip(s, this.scratch);
        for (let t = snap.tick + 1; t <= this.tick; t++) {
            const f = this.frame(t)!;
            this.step(replay, f.bits, t);
            copyShip(replay, f.state);
        }
        copyShip(replay, this.state);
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
    private step(s: ShipState, bits: InputBits, t: number): LifeEvent {
        if (!this.life) {
            stepShip(s, bits);
            return LifeEvent.None;
        }
        const { index, id } = this.life;
        if (!this.deathsHeld) return stepPlayer(s, bits, t, index, id);
        copyShip(s, this.unheld);
        const e = stepPlayer(s, bits, t, index, id);
        if (e !== LifeEvent.Died) return e;
        copyShip(this.unheld, s);
        this.held = true;
        s.grace = true;
        return stepPlayer(s, bits, t, index, id);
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
    }
}
