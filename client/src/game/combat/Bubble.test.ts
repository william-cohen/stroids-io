import { describe, expect, it } from 'vitest';
import { BUBBLE_RECHARGE_TICKS } from '@stroids/shared';
import { POP_TICKS, RETURN_TICKS, bubblePhase } from './Bubble';

const popped = (at: number) => ({ bubble: true, bubbleReadyTick: at + BUBBLE_RECHARGE_TICKS });
const phase = (s: Parameters<typeof bubblePhase>[0], tick: number) => bubblePhase(s, tick).phase;

describe('bubblePhase', () => {
    it('is nothing without a bubble, and up for one that was never hit', () => {
        expect(phase({ bubble: false, bubbleReadyTick: 0 }, 500)).toBe('none');
        expect(phase({ bubble: true, bubbleReadyTick: 0 }, 0)).toBe('up');
        expect(phase({ bubble: true, bubbleReadyTick: 0 }, 5000)).toBe('up');
    });

    it('goes up, popping, down, returning and up again over the 3 s after a hit', () => {
        const s = popped(1000);
        expect(phase(s, 999)).toBe('up');
        expect(phase(s, 1000)).toBe('popping');
        expect(phase(s, 1000 + POP_TICKS - 0.5)).toBe('popping');
        expect(phase(s, 1000 + POP_TICKS)).toBe('down');
        expect(phase(s, 1000 + BUBBLE_RECHARGE_TICKS - RETURN_TICKS - 1)).toBe('down');
        expect(phase(s, 1000 + BUBBLE_RECHARGE_TICKS - RETURN_TICKS)).toBe('returning');
        expect(phase(s, 1000 + BUBBLE_RECHARGE_TICKS - 1)).toBe('returning');
        // The exact tick it returns on is the tick it blocks again (shared bubbleUp).
        expect(phase(s, 1000 + BUBBLE_RECHARGE_TICKS)).toBe('up');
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
