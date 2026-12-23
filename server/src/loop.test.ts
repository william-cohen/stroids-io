import { describe, expect, it } from 'vitest';
import { FixedTimestep } from './loop';

describe('FixedTimestep', () => {
    it('runs one step per stepMs and carries the remainder', () => {
        let steps = 0;
        const t = new FixedTimestep(10, 5, () => steps++);
        expect(t.advance(4)).toBe(0);
        expect(t.msUntilNextStep).toBe(6);
        expect(t.advance(7)).toBe(1); // 11ms accumulated: 1 step, 1ms left over
        expect(t.msUntilNextStep).toBe(9);
        expect(steps).toBe(1);
    });

    it('catches up after a stall', () => {
        const t = new FixedTimestep(10, 5, () => {});
        expect(t.advance(35)).toBe(3);
    });

    it('clamps catch-up steps and drops the rest of the backlog', () => {
        const t = new FixedTimestep(10, 5, () => {});
        expect(t.advance(10_000)).toBe(5);
        expect(t.advance(0)).toBe(0); // no spiral on the next wake-up
    });
});
