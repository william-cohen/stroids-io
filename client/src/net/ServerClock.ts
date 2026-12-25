import { INTERP_DELAY_TICKS, NO_INPUT_LEAD, TICK_MS } from '@stroids/shared';

/** Aim for inputs to arrive at least this many ticks before the server steps them (the smallest lead). */
export const TARGET_LEAD = 1.5;
/** On a jittery link the buffer grows to cover about two deviations of the lead, up to this. */
export const MAX_TARGET_LEAD = 6;
/**
 * The clock starts this much further ahead than its first estimate says, so the first inputs
 * (stamped from one Hello round trip, which jitter can understate by a tick or two) still arrive
 * before the server steps them. The first leads then pull it down, by the usual 5% nudge: about
 * a second for one tick. See #64: with none, 1 join in 3 dropped an input at lag 260 to 400.
 */
export const START_MARGIN_TICKS = 1;
/** The clock never runs more than this much faster or slower than real time. */
export const MAX_RATE_NUDGE = 0.05;
/**
 * A nudge lasts this long, then the clock runs at real time until the next lead comes. Inputs
 * go only when the keys change (at least every 2 s), so feedback can be 2 s apart, and a
 * nudge left on that long would overshoot many times over. Leads come every 67 ms while
 * the keys change, so then this never bites.
 */
export const NUDGE_MS = 4 * 2 * TICK_MS;
/** One lead further off than this, or the smoothed lead further off than SETTLED_RESYNC_TICKS, and the clock jumps instead of nudging. */
export const RESYNC_TICKS = 8;
export const SETTLED_RESYNC_TICKS = 4;
/** Further ahead of the server than RTT + buffer + this, inputs are dropped as too early (the World allows 60). */
export const MAX_AHEAD_TICKS = 30;

/**
 * A snapshot arriving this many ticks behind the stream is stale: one of the burst a server
 * sends catching up after a stall, describing ticks long gone. It can't show the clock is too
 * far ahead (that it is behind, yes).
 */
const STALE_SNAPSHOT_TICKS = 4;
/** How fast the mean stream offset follows each snapshot's arrival: about the last 20 snapshots. */
const STREAM_GAIN = 0.05;
/** One arrival moves it by at most this many ticks' worth of error, so the burst after a stall (every snapshot very late) doesn't drag the average down. */
const STREAM_MAX_STEP_TICKS = 2;

/** The interpolation delay (ticks behind the mean snapshot stream) never goes below or above these. */
export const MIN_INTERP_DELAY = 2;
export const MAX_INTERP_DELAY = 8;
/**
 * The delay covers the snapshot spacing (2 ticks) plus the worst lateness seen recently,
 * plus this much room, so a snapshot a little later than any lately seen still lands in time.
 */
const DELAY_MARGIN_TICKS = 0.5;
/** Lateness is the worst over the last this many ms: a stall keeps the delay up for this long, then it shrinks. */
const JITTER_WINDOW_MS = 8000;
/** Snapshots remembered for it (15 Hz x 8 s = 120; the rest is slack for a faster stream). */
const WINDOW_CAP = 256;
/**
 * How the interpolation clock closes the gap to the delay it wants: its rate is 1 + gap x GAIN,
 * at most this much slower (the delay is growing) or faster (it is shrinking) than real time.
 * Growing is quicker because a stall is what it is for; shrinking is slow enough not to be seen.
 */
const INTERP_RATE_GAIN = 0.05;
const INTERP_SLOWEST = 0.9;
const INTERP_FASTEST = 1.05;
/** So far behind where it wants to be (ticks), the clock may slow right down, but still never runs backwards. */
const INTERP_FAR_BEHIND_TICKS = 8;
const INTERP_SLOWEST_FAR = 0.5;

/**
 * Two clocks, kept apart:
 *
 * - **Predicted tick** (`tick`, `currentTick()`): where the local ship and the asteroids
 *   live, ahead of the server. Described below.
 * - **Interp tick** (`interpTick(nowMs)`): where *other* ships are drawn, in the past.
 *   It follows the snapshot stream, not the server's real clock: the stream is
 *   `latest.tick + time since it arrived`, smoothed over the last few snapshots, so it
 *   already includes the trip time and the snapshots' 2-tick spacing. A few ticks
 *   behind it (the delay), the newest snapshot is nearly always still ahead of the draw time.
 *
 *   The delay adapts: the spacing of 2 ticks plus the latest any snapshot has lately
 *   arrived (the worst of the last 8 s, never below 2 or above 8 ticks, started at
 *   INTERP_DELAY_TICKS). A calm link shrinks it, a stall grows it. The clock gets there by
 *   running up to 10% slower or 5% faster, never by jumping, and never backwards: the
 *   tick is a straight line in `nowMs` between snapshots, so a hidden tab needs no catch-up
 *   and plays that happen at a tick (a death) are never undone.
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
    /** Server tick of the snapshot stream minus the local clock in ticks, smoothed (see interpTick). NaN until the first snapshot. */
    private streamOffset = NaN;
    /** Recent snapshot arrivals as (local ms, stream offset it showed), a ring, oldest first from `winHead`. */
    private readonly winMs = new Float64Array(WINDOW_CAP);
    private readonly winSeen = new Float64Array(WINDOW_CAP);
    private winHead = 0;
    private winCount = 0;
    /** The interp tick is `anchorTick + (nowMs - anchorMs) / TICK_MS * interpRate`, re-anchored by each snapshot. */
    private anchorMs = 0;
    private anchorTick = 0;
    interpRate = 1;
    /** Ticks the smoothed stream's worst recent lateness spans (see `jitterTicks`). */
    private jitter = 0;
    /** Times the interp clock jumped forward (a long gap it could not close by running faster). */
    interpJumps = 0;
    /** After a jump: ignore feedback until an input after this seq is acked, or this tick. */
    private settleSeq = -1;
    private settleTick = 0;

    /** When `tick` was last brought up to date (ms, the caller's clock). */
    private atMs = 0;
    /** `rate` applies until then; after it, real time (see NUDGE_MS). */
    private nudgeUntilMs = 0;

    /**
     * Start from the Welcome: `serverTick` was the server's tick when it answered,
     * `rttMs` the Hello round trip, `nowMs` the time it arrived.
     */
    start(serverTick: number, rttMs: number, nowMs: number): void {
        this.atMs = nowMs;
        this.rttMs = rttMs;
        this.tick = serverTick + rttMs / TICK_MS + TARGET_LEAD + START_MARGIN_TICKS;
        this.lead = TARGET_LEAD;
        this.leadDev = 0;
        this.target = TARGET_LEAD;
        this.rate = 1;
        this.settleSeq = -1;
        this.streamOffset = NaN;
        this.winHead = 0;
        this.winCount = 0;
        this.interpRate = 1;
        this.jitter = 0;
    }

    /**
     * The tick other ships are drawn at. A straight line in `nowMs` between snapshots, so
     * it depends on nothing but the time asked, and never goes backwards.
     */
    interpTick(nowMs: number): number {
        return this.anchorTick + ((nowMs - this.anchorMs) / TICK_MS) * this.interpRate;
    }

    /** How many ticks the draw time is behind the (mean) snapshot stream now: what the overlay calls the delay. */
    interpDelay(nowMs: number): number {
        return nowMs / TICK_MS + this.streamOffset - this.interpTick(nowMs);
    }

    /** How late snapshots were, at worst, over the last few seconds, in ticks (0 on a perfectly steady link). */
    get jitterTicks(): number {
        return this.jitter;
    }

    /** The delay the clock is heading for: spacing + worst lateness + margin, within [MIN, MAX]. */
    private wantedDelay(): number {
        return Math.min(MAX_INTERP_DELAY, Math.max(MIN_INTERP_DELAY, 2 + this.jitter + DELAY_MARGIN_TICKS));
    }

    /** Note an arrival, drop those older than the window, and set `jitter` to the stream's mean offset minus the lowest it showed. */
    private measureJitter(seen: number, nowMs: number): void {
        const slot = (this.winHead + this.winCount) % WINDOW_CAP;
        if (this.winCount === WINDOW_CAP) this.winHead = (this.winHead + 1) % WINDOW_CAP;
        else this.winCount++;
        this.winMs[slot] = nowMs;
        this.winSeen[slot] = seen;
        while (this.winCount > 1 && nowMs - this.winMs[this.winHead] > JITTER_WINDOW_MS) {
            this.winHead = (this.winHead + 1) % WINDOW_CAP;
            this.winCount--;
        }
        let lowest = Infinity;
        for (let i = 0; i < this.winCount; i++) lowest = Math.min(lowest, this.winSeen[(this.winHead + i) % WINDOW_CAP]);
        this.jitter = Math.max(0, this.streamOffset - lowest);
    }

    /** Steer the interp clock toward the delay it wants. `first`: no clock yet, start at INTERP_DELAY_TICKS. */
    private steerInterp(nowMs: number, first: boolean): void {
        const goal = nowMs / TICK_MS + this.streamOffset - this.wantedDelay();
        if (first) {
            this.anchorTick = nowMs / TICK_MS + this.streamOffset - INTERP_DELAY_TICKS;
            this.anchorMs = nowMs;
            this.interpRate = 1;
            return;
        }
        const now = this.interpTick(nowMs);
        this.anchorTick = now;
        this.anchorMs = nowMs;
        const gap = goal - now; // > 0: too far behind, run faster
        if (gap > MAX_INTERP_DELAY) {
            // Further behind than running faster could fix in a few seconds (a long gap): jump forward.
            this.anchorTick = goal;
            this.interpRate = 1;
            this.interpJumps++;
            return;
        }
        const slowest = gap < -INTERP_FAR_BEHIND_TICKS ? INTERP_SLOWEST_FAR : INTERP_SLOWEST;
        this.interpRate = Math.min(INTERP_FASTEST, Math.max(slowest, 1 + gap * INTERP_RATE_GAIN));
    }

    /**
     * Bring the clock up to `nowMs`. It runs on elapsed time, not frames: snapshots
     * call this too, so a hidden tab (no frames) keeps true time and isn't counted twice.
     */
    advanceTo(nowMs: number): void {
        const dt = nowMs - this.atMs;
        if (dt > 0) {
            const nudged = Math.max(0, Math.min(nowMs, this.nudgeUntilMs) - this.atMs);
            this.tick += (nudged * this.rate + (dt - nudged)) / TICK_MS;
            if (nowMs >= this.nudgeUntilMs) this.rate = 1;
        }
        this.atMs = nowMs;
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
        // when it arrives; averaging smooths jitter, and how far the latest arrival fell
        // below it sets the delay. Interpolation needs these to be steady, so they are
        // independent of the prediction clock's jumps.
        const seen = snap.tick - nowMs / TICK_MS;
        const first = Number.isNaN(this.streamOffset);
        const stale = !first && seen < this.streamOffset - STALE_SNAPSHOT_TICKS;
        const off = Math.max(-STREAM_MAX_STEP_TICKS, Math.min(STREAM_MAX_STEP_TICKS, seen - this.streamOffset));
        this.streamOffset = first ? seen : this.streamOffset + off * STREAM_GAIN;
        this.measureJitter(seen, nowMs);
        this.steerInterp(nowMs, first);
        const { tick: snapshotTick, inputLead } = snap;
        const ideal = snapshotTick + this.rttMs / TICK_MS + this.target;
        if (this.tick < snapshotTick || (!stale && this.tick > ideal + MAX_AHEAD_TICKS)) {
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
        this.target = Math.min(MAX_TARGET_LEAD, Math.max(TARGET_LEAD, 1.5 + 2 * this.leadDev));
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
        this.nudgeUntilMs = nowMs + NUDGE_MS;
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
