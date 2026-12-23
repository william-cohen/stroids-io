import type { Logger } from './logger';

/**
 * Accumulator that turns irregular elapsed time into a whole number of fixed steps.
 * Pure (no timers, no clock) so it can be unit-tested with fake time.
 */
export class FixedTimestep {
    private accumulator = 0;

    constructor(
        readonly stepMs: number,
        private readonly maxCatchUpSteps: number,
        private readonly onStep: () => void,
    ) {}

    /** Time until the next step is due. */
    get msUntilNextStep(): number {
        return Math.max(0, this.stepMs - this.accumulator);
    }

    /**
     * Add elapsed time and run every step that is now due, up to `maxCatchUpSteps`.
     * Any backlog beyond that is dropped: after a long stall the game skips ahead
     * rather than spending the next seconds in a catch-up spiral.
     */
    advance(elapsedMs: number): number {
        this.accumulator += elapsedMs;
        let steps = 0;
        while (this.accumulator >= this.stepMs && steps < this.maxCatchUpSteps) {
            this.accumulator -= this.stepMs;
            this.onStep();
            steps++;
        }
        if (this.accumulator >= this.stepMs) this.accumulator %= this.stepMs;
        return steps;
    }
}

export const MAX_CATCH_UP_STEPS = 5;

/**
 * Run `onTick(dtSeconds)` at `tickRate` Hz on a monotonic clock. Each wake-up
 * measures real elapsed time, so a late timer just runs extra ticks next time
 * instead of drifting. A throwing tick is logged and does not stop the loop.
 * Returns a function that stops it.
 */
export function startLoop(
    tickRate: number,
    onTick: (dt: number) => void,
    log: Logger,
    maxCatchUpSteps = MAX_CATCH_UP_STEPS,
): () => void {
    const dt = 1 / tickRate;
    const timestep = new FixedTimestep(1000 / tickRate, maxCatchUpSteps, () => {
        try {
            onTick(dt);
        } catch (err) {
            log.error('tick failed', err);
        }
    });

    let last = performance.now();
    let timer: NodeJS.Timeout;
    const wake = () => {
        const now = performance.now();
        timestep.advance(now - last);
        last = now;
        timer = setTimeout(wake, Math.max(1, timestep.msUntilNextStep));
    };
    timer = setTimeout(wake, timestep.stepMs);

    return () => clearTimeout(timer);
}
