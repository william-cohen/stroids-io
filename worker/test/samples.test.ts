import { describe, expect, it } from 'vitest';
import { Samples } from '../src/samples';

describe('Samples', () => {
    it('is all zeros while empty', () => {
        expect(new Samples(8).summary()).toEqual({ n: 0, p50: 0, p99: 0, max: 0, mean: 0 });
    });

    it('gives the percentiles, max and mean of what was pushed', () => {
        const s = new Samples(200);
        for (let i = 1; i <= 100; i++) s.push(i);
        const sum = s.summary();
        expect(sum).toMatchObject({ n: 100, max: 100, mean: 50.5 });
        expect(sum.p50).toBe(51);
        expect(sum.p99).toBe(100);
    });

    it('keeps the newest `size` samples, and `count` narrows to the newest few', () => {
        const s = new Samples(4);
        for (let i = 1; i <= 10; i++) s.push(i);
        expect(s.summary()).toMatchObject({ n: 4, max: 10, mean: 8.5 });
        expect(s.summary(2)).toMatchObject({ n: 2, max: 10, mean: 9.5 });
        expect(s.summary(99).n).toBe(4);
    });
});
