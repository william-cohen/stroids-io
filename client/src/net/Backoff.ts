/**
 * How long to wait before the next reconnect attempt: 1 s, then 2, 4, 8, 16, and 30 s from then on,
 * each varied by up to ±20% so a crowd dropped together (a deploy) doesn't come back together.
 * Every upgrade request is billed, and a World that is restarting or a capped IP won't be
 * helped by being asked once a second. `reset()` once a connection is really up (its Welcome).
 */
export class Backoff {
    private failures = 0;

    constructor(
        private readonly random: () => number = Math.random,
        private readonly baseMs = 1000,
        private readonly maxMs = 30_000,
        private readonly jitter = 0.2,
    ) {}

    /** The wait before the next attempt, in ms. */
    next(): number {
        const wait = this.baseMs * 2 ** Math.min(this.failures++, 30);
        return Math.min(this.maxMs, Math.round(wait * (1 + this.jitter * (2 * this.random() - 1))));
    }

    reset(): void {
        this.failures = 0;
    }
}
