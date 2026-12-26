import { describe, expect, it } from 'vitest';
import { BUBBLE_RECHARGE_TICKS } from '@stroids/shared';
import { BACK_TICKS, POP_TICKS, bubblePhase } from './Bubble';

const popped = (at: number) => ({ bubble: true, bubbleReadyTick: at + BUBBLE_RECHARGE_TICKS });
const phase = (s: Parameters<typeof bubblePhase>[0], tick: number) => bubblePhase(s, tick).phase;

describe('bubblePhase', () => {
    it('is nothing without a bubble, and up for one that was never hit', () => {
        expect(phase({ bubble: false, bubbleReadyTick: 0 }, 500)).toBe('none');
        expect(phase({ bubble: true, bubbleReadyTick: 0 }, 0)).toBe('up');
        expect(phase({ bubble: true, bubbleReadyTick: 0 }, 5000)).toBe('up');
    });

    it('goes up, popping, down and up again over the recharge after a hit, with a coming-back hexagon for 0.4 s', () => {
        const s = popped(1000);
        expect(phase(s, 999)).toBe('up');
        expect(phase(s, 1000)).toBe('popping');
        expect(phase(s, 1000 + POP_TICKS - 0.5)).toBe('popping');
        expect(phase(s, 1000 + POP_TICKS)).toBe('down');
        expect(phase(s, 1000 + BUBBLE_RECHARGE_TICKS - 1)).toBe('down');
        // The exact tick it returns on is the tick it blocks again (shared bubbleUp).
        const ready = 1000 + BUBBLE_RECHARGE_TICKS;
        expect(phase(s, ready)).toBe('up');
        expect(bubblePhase(s, ready).back).toBe(0);
        expect(bubblePhase(s, ready + BACK_TICKS / 2).back).toBeCloseTo(0.5, 9);
        expect(bubblePhase(s, ready + BACK_TICKS).back).toBe(1);
        // Never hit: no pop, no return.
        expect(bubblePhase({ bubble: true, bubbleReadyTick: 0 }, 3).back).toBe(1);
    });

    it('fills its recharge arc from 0 to 1 while it is down', () => {
        const s = popped(1000);
        const a = bubblePhase(s, 1000 + POP_TICKS).progress;
        const b = bubblePhase(s, 1000 + 60).progress;
        expect(a).toBeGreaterThan(0);
        expect(b).toBeCloseTo(60 / BUBBLE_RECHARGE_TICKS, 9);
        expect(b).toBeGreaterThan(a);
    });
});
