import { NO_INPUT_LEAD, TICK_MS } from '@stroids/shared';

/** Aim for inputs to arrive this many ticks before the server steps them (the smallest lead). */
export const TARGET_LEAD = 1.5;
/** The clock never runs more than this much faster or slower than real time. */
export const MAX_RATE_NUDGE = 0.05;
/** Further off than this and the clock jumps instead of nudging. */
export const RESYNC_TICKS = 8;

/**
 * The client's tick: where the local ship lives. It runs ahead of the server by about
 * one-way latency plus TARGET_LEAD, so the input for tick T reaches the server just
 * before the server steps T.
 *
 * It starts from the Welcome tick and the Hello round trip, then steers by the
 * `inputLead` each snapshot reports: inputs arriving too early slow the clock down,
 * too late speed it up, by at most ±5%, so time never visibly jumps.
 */
export class ServerClock {
    /** The client's tick, fractional: the integer part is the last tick due to be stepped. */
    tick = 0;
    rate = 1;
    /** Smoothed smallest input lead, in ticks. */
    lead = TARGET_LEAD;
    /** Smoothed round trip in ms. */
    rttMs = 0;
    resyncs = 0;

    /** Start from the Welcome: `serverTick` was the server's tick when it answered, `rttMs` the Hello round trip. */
    start(serverTick: number, rttMs: number): void {
        this.rttMs = rttMs;
        this.tick = serverTick + rttMs / TICK_MS + TARGET_LEAD;
        this.lead = TARGET_LEAD;
        this.rate = 1;
    }

    advance(dtMs: number): void {
        this.tick += (dtMs / TICK_MS) * this.rate;
    }

    /** The tick to draw the world at (asteroids, and later collisions). */
    currentTick(): number {
        return this.tick;
    }

    /** Feed a snapshot. Returns true if the clock jumped (prediction must restart). */
    onSnapshot(snapshotTick: number, inputLead: number): boolean {
        if (inputLead === NO_INPUT_LEAD) return false;
        // Our tick minus the server's at receipt is RTT (in ticks) plus the lead.
        const rttTicks = this.tick - snapshotTick - inputLead;
        if (rttTicks > 0) this.rttMs += (rttTicks * TICK_MS - this.rttMs) * 0.1;

        this.lead += (inputLead - this.lead) * 0.15;
        const err = this.lead - TARGET_LEAD;
        if (Math.abs(inputLead - TARGET_LEAD) > RESYNC_TICKS) {
            this.tick += TARGET_LEAD - inputLead;
            this.lead = TARGET_LEAD;
            this.rate = 1;
            this.resyncs++;
            return true;
        }
        this.rate = 1 - Math.max(-MAX_RATE_NUDGE, Math.min(MAX_RATE_NUDGE, err * 0.04));
        return false;
    }
}
