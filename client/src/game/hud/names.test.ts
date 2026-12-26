import { describe, expect, it } from 'vitest';
import { namePieces, splitBot } from './draw';

describe('a bot or ace tag is drawn dim, before the name', () => {
    it('splits [bot] and [ace], and leaves a person\'s name whole', () => {
        expect(splitBot('[bot] Vega')).toEqual(['[bot] ', 'Vega']);
        expect(splitBot('[ace] Vega')).toEqual(['[ace] ', 'Vega']);
        expect(splitBot('Vega')).toEqual(['', 'Vega']);
        expect(splitBot('[acer] Vega')).toEqual(['', '[acer] Vega']);
    });

    it('draws the tag at 70% and the name at full strength, for either', () => {
        for (const tag of ['[bot] ', '[ace] ']) {
            expect(namePieces(`${tag}Nova`, 0xffffff)).toEqual([[tag, 0xffffff, 0.7], ['Nova', 0xffffff]]);
        }
        expect(namePieces('Nova', 0xffffff)).toEqual([['Nova', 0xffffff]]);
    });
});
