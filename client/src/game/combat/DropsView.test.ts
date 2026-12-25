import { describe, expect, it } from 'vitest';
import { DROP_POINTS, KILL_POINTS, SPARE_UPGRADE_POINTS } from '@stroids/shared';
import { pointsNote } from './DropsView';

describe('a drop\'s points note', () => {
    it('names the drop\'s worth, not the jump: the alive points scored in the same frames stay out', () => {
        expect(DROP_POINTS).toBe(SPARE_UPGRADE_POINTS);
        expect(pointsNote(DROP_POINTS)).toBe('+100');
        expect(pointsNote(DROP_POINTS + 1)).toBe('+100');
        expect(pointsNote(DROP_POINTS + 3)).toBe('+100');
        // Two in the same frames (a drop and a spare upgrade).
        expect(pointsNote(2 * DROP_POINTS + 1)).toBe('+200');
    });

    it('says nothing for alive time alone, or for a kill (the HUD has its own word)', () => {
        expect(pointsNote(1)).toBeUndefined();
        expect(pointsNote(3)).toBeUndefined();
        expect(pointsNote(KILL_POINTS)).toBeUndefined();
        expect(pointsNote(KILL_POINTS + 2)).toBeUndefined();
    });
});
