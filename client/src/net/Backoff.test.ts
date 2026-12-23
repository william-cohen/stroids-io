import { afterEach, describe, expect, it, vi } from 'vitest';
import { Backoff } from './Backoff';

afterEach(() => vi.useRealTimers());

describe('Backoff', () => {
    it('doubles from 1 s up to 30 s, then holds', () => {
        const b = new Backoff(() => 0.5); // no jitter
        expect(Array.from({ length: 8 }, () => b.next())).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    });

    it('varies each wait by at most ±20%, and never past 30 s', () => {
        const low = new Backoff(() => 0);
        const high = new Backoff(() => 1);
        expect([low.next(), low.next(), low.next()]).toEqual([800, 1600, 3200]);
        expect([high.next(), high.next(), high.next()]).toEqual([1200, 2400, 4800]);
        for (let i = 0; i < 20; i++) expect(high.next()).toBeLessThanOrEqual(30_000);
    });

    it('starts again at 1 s after reset', () => {
        const b = new Backoff(() => 0.5);
        b.next(); b.next(); b.next();
        b.reset();
        expect(b.next()).toBe(1000);
    });

    it('spreads a crowd: waits differ between clients', () => {
        const waits = new Set(Array.from({ length: 50 }, () => new Backoff().next()));
        expect(waits.size).toBeGreaterThan(20);
        for (const w of waits) expect(w >= 800 && w <= 1200).toBe(true);
    });

    // The loop Game.ts runs: a failed attempt (a 429, a World still restarting) schedules the next one.
    it('against a server that refuses for 5 minutes, asks about 14 times, not 300', () => {
        vi.useFakeTimers();
        const b = new Backoff(() => 0.5);
        const attempts: number[] = [];
        const t0 = Date.now();
        const attempt = (): void => {
            attempts.push(Math.round((Date.now() - t0) / 1000));
            setTimeout(attempt, b.next());
        };
        attempt();
        vi.advanceTimersByTime(300_000);
        expect(attempts).toEqual([0, 1, 3, 7, 15, 31, 61, 91, 121, 151, 181, 211, 241, 271]);
    });
});
