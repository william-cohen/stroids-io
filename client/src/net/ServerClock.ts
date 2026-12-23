import { INTERP_DELAY_TICKS, NO_INPUT_LEAD, TICK_MS } from '@stroids/shared';

/** Aim for inputs to arrive at least this many ticks before the server steps them (the smallest lead). */
export const TARGET_LEAD = 1.5;
/** On a jittery link the buffer grows to cover about two deviations of the lead, up to this. */
export const MAX_TARGET_LEAD = 6;
/** The clock never runs more than this much faster or slower than real time. */
export const MAX_RATE_NUDGE = 0.05;
/** One lead further off than this, or the smoothed lead further off than SETTLED_RESYNC_TICKS, and the clock jumps instead of nudging. */
export const RESYNC_TICKS = 8;
export const SETTLED_RESYNC_TICKS = 4;
/** Further ahead of the server than RTT + buffer + this, inputs are dropped as too early (the World allows 60). */
export const MAX_AHEAD_TICKS = 30;

/** How fast the stream offset follows each snapshot's arrival: about the last 20 snapshots. */
const STREAM_GAIN = 0.05;
/** An arrival this far (in ticks) from the stream's estimate means a stall or a resync: take it as is. */
const STREAM_JUMP_TICKS = 8;

/**
 * Two clocks, kept apart:
 *
 * - **Predicted tick** (`tick`, `currentTick()`): where the local ship and the asteroids
 *   live, ahead of the server. Described below.
 * - **Interp tick** (`interpTick(nowMs)`): where *other* ships are drawn, in the past.
 *   It follows the snapshot stream, not the server's real clock: the stream is
 *   `latest.tick + time since it arrived`, smoothed over the last few snapshots, so it
 *   already includes the trip time and the snapshots' 2-tick spacing. INTERP_DELAY_TICKS
 *   behind it, the newest snapshot is nearly always still ahead of the draw time.
 *
 * The predicted tick runs ahead of the server by about one-way latency plus
 * TARGET_LEAD, so the input for tick T reaches the server just before the server steps T.
 *
 * It starts from the Welcome tick and the Hello round trip, then steers by the
 * `inputLead` each snapshot reports: inputs arriving too early slow the clock down,
 * too late speed it up, by at most ±5%, so time never visibly jumps. The buffer it aims
 * for grows with the jitter it sees: on a steady link inputs arrive 1.5 ticks early,
 * on a jittery one early enough that few miss their tick.
 */
export class ServerClock {
    /** The predicted tick, fractional: the integer part is the last tick due to be stepped. */
    tick = 0;
    rate = 1;
    /** Smoothed smallest input lead, in ticks. */
    lead = TARGET_LEAD;
    /** Smoothed deviation of the lead (jitter, in ticks), and the buffer it calls for. */
    leadDev = 0;
    target = TARGET_LEAD;
    /** Smoothed round trip in ms. */
    rttMs = 0;
    resyncs = 0;
    /** Server tick of the snapshot stream minus the local clock in ticks (see interpTick). NaN until the first snapshot. */
    private streamOffset = NaN;
    /** After a jump: ignore feedback until an input after this seq is acked, or this tick. */
    private settleSeq = -1;
    private settleTick = 0;

    /** When `tick` was last brought up to date (ms, the caller's clock). */
    private atMs = 0;

    /**
     * Start from the Welcome: `serverTick` was the server's tick when it answered,
     * `rttMs` the Hello round trip, `nowMs` the time it arrived.
     */
    start(serverTick: number, rttMs: number, nowMs: number): void {
        this.atMs = nowMs;
        this.rttMs = rttMs;
        this.tick = serverTick + rttMs / TICK_MS + TARGET_LEAD;
        this.lead = TARGET_LEAD;
        this.leadDev = 0;
        this.target = TARGET_LEAD;
        this.rate = 1;
        this.settleSeq = -1;
        this.streamOffset = NaN;
    }

    /** The tick other ships are drawn at: the snapshot stream's tick at `nowMs` minus INTERP_DELAY_TICKS. */
    interpTick(nowMs: number): number {
        return nowMs / TICK_MS + this.streamOffset - INTERP_DELAY_TICKS;
    }

    /**
     * Bring the clock up to `nowMs`. It runs on elapsed time, not frames: snapshots
     * call this too, so a hidden tab (no frames) keeps true time and isn't counted twice.
     */
    advanceTo(nowMs: number): void {
        const dt = nowMs - this.atMs;
        this.atMs = nowMs;
        if (dt > 0) this.tick += (dt / TICK_MS) * this.rate;
    }

    /** The tick to draw the world at (asteroids, and later collisions). */
    currentTick(): number {
        return this.tick;
    }

    /**
     * Feed a snapshot. `sentSeq` is the seq of the last input sent so far. Returns true
     * if the clock jumped (prediction must restart).
     *
     * Feedback lags by a round trip: the leads in a snapshot describe inputs sent about
     * one RTT ago. So after a jump the clock ignores leads until the server acks an input
     * sent after the jump (or 30 ticks pass); otherwise it would correct twice.
     */
    onSnapshot(snap: { tick: number; inputLead: number; ackSeq: number }, sentSeq: number, nowMs: number): boolean {
        this.advanceTo(nowMs);
        // The stream's offset is how far each snapshot's tick is ahead of the local clock
        // when it arrives; averaging smooths jitter. Interpolation only needs it to be
        // steady, so it is independent of the prediction clock's jumps.
        const seen = snap.tick - nowMs / TICK_MS;
        this.streamOffset = Number.isNaN(this.streamOffset) || Math.abs(seen - this.streamOffset) > STREAM_JUMP_TICKS
            ? seen
            : this.streamOffset + (seen - this.streamOffset) * STREAM_GAIN;
        const { tick: snapshotTick, inputLead } = snap;
        const ideal = snapshotTick + this.rttMs / TICK_MS + this.target;
        if (this.tick < snapshotTick || this.tick > ideal + MAX_AHEAD_TICKS) {
            // Behind the server itself (every input we'd send is already late) or so far
            // ahead that the server drops them as too early: either way no lead would come
            // back to steer by. Jump to where we should be.
            this.tick = ideal;
            return this.jumped(sentSeq, snapshotTick);
        }
        if (inputLead === NO_INPUT_LEAD) return false;
        if (snap.ackSeq <= this.settleSeq && snapshotTick < this.settleTick) return false;

        // Our tick minus the server's at receipt is RTT (in ticks) plus the lead.
        const rttTicks = this.tick - snapshotTick - inputLead;
        if (rttTicks > 0) this.rttMs += (rttTicks * TICK_MS - this.rttMs) * 0.1;

        this.leadDev += (Math.abs(inputLead - this.lead) - this.leadDev) * 0.05;
        this.target = Math.min(MAX_TARGET_LEAD, Math.max(TARGET_LEAD, 1 + 2 * this.leadDev));
        this.lead += (inputLead - this.lead) * 0.15;
        if (Math.abs(inputLead - this.target) > RESYNC_TICKS) {
            this.tick += this.target - inputLead;
            return this.jumped(sentSeq, snapshotTick);
        }
        if (Math.abs(this.lead - this.target) > SETTLED_RESYNC_TICKS) {
            // Steadily off by more than ±5% could fix in a second or two (a bad first estimate).
            this.tick += this.target - this.lead;
            return this.jumped(sentSeq, snapshotTick);
        }
        const err = this.lead - this.target;
        this.rate = 1 - Math.max(-MAX_RATE_NUDGE, Math.min(MAX_RATE_NUDGE, err * 0.04));
        return false;
    }

    private jumped(sentSeq: number, snapshotTick: number): boolean {
        this.lead = this.target;
        this.rate = 1;
        this.resyncs++;
        this.settleSeq = sentSeq;
        this.settleTick = snapshotTick + 30;
        return true;
    }
}
