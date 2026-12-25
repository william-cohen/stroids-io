import { describe, expect, it } from 'vitest';
import { INTERP_DELAY_TICKS, NO_INPUT_LEAD, TICK_MS } from '@stroids/shared';
import { MAX_INTERP_DELAY, MIN_INTERP_DELAY, START_MARGIN_TICKS, ServerClock, TARGET_LEAD } from './ServerClock';

/** Feed a snapshot that the server stamped `tick`, arriving at `nowMs` (the inputs side doesn't matter here). */
function snap(clock: ServerClock, tick: number, nowMs: number): void {
    clock.onSnapshot({ tick, inputLead: NO_INPUT_LEAD, ackSeq: 0 }, 0, nowMs);
}

/** A steady stream: a snapshot every 2 ticks, `lateMs(i)` after it was due. Returns the last time fed. */
function stream(clock: ServerClock, fromTick: number, count: number, lateMs: (i: number) => number, startMs = 10_000): number {
    let now = startMs;
    for (let i = 0; i < count; i++) {
        now = startMs + i * 2 * TICK_MS + lateMs(i);
        snap(clock, fromTick + i * 2, now);
    }
    return now;
}

describe('ServerClock interp tick', () => {
    it('starts INTERP_DELAY_TICKS behind the stream and then adapts', () => {
        const clock = new ServerClock();
        snap(clock, 100, 5000);
        expect(clock.interpDelay(5000)).toBeCloseTo(INTERP_DELAY_TICKS, 9);
        expect(clock.interpTick(5000 + 10 * TICK_MS)).toBeCloseTo(110 - INTERP_DELAY_TICKS, 9);
    });

    it('on a steady link it settles at the spacing plus the margin, inside [MIN, MAX]', () => {
        const clock = new ServerClock();
        const end = stream(clock, 100, 400, () => 0);
        expect(clock.jitterTicks).toBeCloseTo(0, 9);
        expect(clock.interpDelay(end)).toBeGreaterThan(MIN_INTERP_DELAY);
        expect(clock.interpDelay(end)).toBeCloseTo(2.5, 1);
    });

    it('after a stall it grows, up to the cap, and never past it', () => {
        const clock = new ServerClock();
        let now = stream(clock, 100, 100, () => 0);
        // The next snapshot is 300 ms (9 ticks) late; the ones queued behind it arrive together.
        const tick = 100 + 100 * 2;
        for (let k = 0; k < 5; k++) snap(clock, tick + 2 * k, now + 9 * TICK_MS + k);
        now += 9 * TICK_MS + 5;
        expect(clock.jitterTicks).toBeGreaterThan(5);
        // Keep the stream calm for 4 s: the clock has had time to get there.
        const end = stream(clock, tick + 10, 60, () => 0, now + 2 * TICK_MS);
        expect(clock.interpDelay(end)).toBeGreaterThan(7.5);
        expect(clock.interpDelay(end)).toBeLessThanOrEqual(MAX_INTERP_DELAY + 0.1);
    });

    it('never runs backwards and never faster than +5% or slower than -10%, whatever arrives', () => {
        const clock = new ServerClock();
        // A very rough stream: lateness anywhere from 0 to 400 ms, snapshots in order.
        let seed = 7;
        const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
        let last = 0;
        let prev = NaN;
        let prevMs = 0;
        for (let i = 0; i < 2000; i++) {
            const at = Math.max(last, 10_000 + i * 2 * TICK_MS + random() * 400);
            last = at;
            snap(clock, 100 + i * 2, at);
            // Probe at the arrival and a few ms before the next one.
            for (const ms of [at, at + 7, at + 21]) {
                const t = clock.interpTick(ms);
                if (!Number.isNaN(prev) && ms > prevMs) {
                    expect(t).toBeGreaterThanOrEqual(prev);
                    const rate = (t - prev) / ((ms - prevMs) / TICK_MS);
                    // Between two probes a snapshot may have changed the rate: still inside the limits.
                    expect(rate).toBeLessThanOrEqual(1.05 + 1e-9);
                    expect(rate).toBeGreaterThanOrEqual(0.9 - 1e-9);
                }
                prev = t;
                prevMs = ms;
            }
        }
        expect(clock.interpJumps).toBe(0);
    });

    it('depends only on the time asked: a hidden tab with no frames needs no catch-up', () => {
        const a = new ServerClock();
        const b = new ServerClock();
        const end = stream(a, 100, 200, (i) => (i * 37) % 60);
        stream(b, 100, 200, (i) => (i * 37) % 60);
        // `a` is asked every frame, `b` not at all in between: the same answer.
        for (let ms = 10_000; ms < end; ms += 16) a.interpTick(ms);
        expect(b.interpTick(end + 5000)).toBe(a.interpTick(end + 5000));
    });

    it('shrinks again, gradually, once the stall has left the window', () => {
        const clock = new ServerClock();
        let now = stream(clock, 100, 100, () => 0);
        const tick = 300;
        for (let k = 0; k < 5; k++) snap(clock, tick + 2 * k, now + 9 * TICK_MS + k);
        now += 9 * TICK_MS + 5;
        let end = stream(clock, tick + 10, 60, () => 0, now + 2 * TICK_MS); // 4 s on
        const grown = clock.interpDelay(end);
        expect(grown).toBeGreaterThan(7);
        // 20 s of calm: the stall is forgotten after 8 s and the delay is back near 2.5.
        end = stream(clock, tick + 10 + 120, 300, () => 0, end + 2 * TICK_MS);
        expect(clock.interpDelay(end)).toBeLessThan(2.8);
        expect(clock.interpDelay(end)).toBeGreaterThan(MIN_INTERP_DELAY);
    });
});

describe('ServerClock prediction clock', () => {
    it('a burst of stale snapshots (a server catching up after a stall) does not jump it back', () => {
        // The server steps tick `100 + ms / TICK_MS`; each snapshot takes 100 ms (3 ticks) to arrive.
        const serverAt = (ms: number) => 100 + (ms - 10_000) / TICK_MS;
        const clock = new ServerClock();
        clock.start(100 - 3, 200, 10_000);
        let now = 10_000;
        for (let i = 1; i <= 60; i++) {
            now = 10_000 + i * 2 * TICK_MS;
            clock.onSnapshot({ tick: Math.round(serverAt(now)) - 3, inputLead: NO_INPUT_LEAD, ackSeq: 0 }, 0, now);
        }
        // A tick ahead of where it aims, as steering by sparse leads leaves it at times (inside every threshold).
        clock.tick += 1;
        const resyncs = clock.resyncs;
        const before = clock.tick - serverAt(now);
        // A 3 s stall, then the 30 ticks it catches up, all arriving at once: their ticks are
        // up to a second old, but the clock (running on real time all along) was right.
        now += 3000;
        const wall = Math.round(serverAt(now)) - 3;
        for (let t = wall - 30; t <= wall; t += 2) clock.onSnapshot({ tick: t, inputLead: NO_INPUT_LEAD, ackSeq: 0 }, 0, now);
        expect(clock.resyncs).toBe(resyncs);
        expect(clock.tick - serverAt(now)).toBeCloseTo(before, 0);
    });
});

describe('ServerClock start', () => {
    it('starts START_MARGIN_TICKS past the first estimate, so jitter in the Hello round trip does not make the first inputs late (#64)', () => {
        const clock = new ServerClock();
        clock.start(100, 200, 10_000);
        expect(clock.tick).toBeCloseTo(100 + 200 / TICK_MS + TARGET_LEAD + START_MARGIN_TICKS, 9);
    });
});
