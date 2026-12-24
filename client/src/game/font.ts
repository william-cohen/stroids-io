import { CanvasTextMetrics } from 'pixi.js';

/** The HUD font (VT323, declared in style.css) and the HUD layout that depends on its sizes. */
export const FONT = 'VT323';

/** Text sizes in px. VT323 is small for its em, so these run larger than a usual UI font. */
export const SIZE = { name: 22, score: 22, ping: 22, leader: 27, leaderPhone: 22, enemy: 19 } as const;

/**
 * Measure fonts as Pixi 4 did, so the HUD draws where this layout was made for, pixel for pixel.
 * Pixi 8 takes a text's ascent from the tallest glyph in "|ÉqÅM", a fraction of a pixel, and
 * VT323's accented capitals stand far above its other letters: every line sat ~6 px lower and
 * blurred. Pixi 4 scanned pixels on a canvas whose baseline was 1.4 × the width of "M", so its
 * ascent was a whole pixel count, cut at that baseline. (This cache replaces Pixi's, so
 * `CanvasTextMetrics.clearMetrics()` no longer re-measures.)
 */
const fontMetrics = new Map<string, ReturnType<typeof CanvasTextMetrics.measureFont>>();
CanvasTextMetrics.measureFont = (font) => {
    let m = fontMetrics.get(font);
    if (m) return m;
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = font;
    const box = ctx.measureText('|ÉqÅM');
    const em = Math.ceil(ctx.measureText('M').width);
    const baseline = (em * 1.4) | 0;
    const ascent = Math.min(Math.ceil(box.actualBoundingBoxAscent), baseline);
    const descent = Math.min(Math.ceil(box.actualBoundingBoxDescent), 2 * em - baseline);
    m = { ascent, descent, fontSize: ascent + descent };
    fontMetrics.set(font, m);
    return m;
};

/** Resolves once the font can be drawn, so Pixi text made after this never falls back. */
export const fontReady = (): Promise<unknown> => document.fonts.load(`16px "${FONT}"`).catch(() => undefined);

const ROW = SIZE.name + 8;
/** Phones get a second HUD row: the leader goes under name and score. */
const PHONE_WIDTH = 700;
export const TOP = 30;
export const SCORE_Y = TOP + ROW;
export const leaderY = (canvasWidth: number): number => (canvasWidth < PHONE_WIDTH ? TOP + 2 * ROW + 8 : TOP);
export const leaderSize = (canvasWidth: number): number => (canvasWidth < PHONE_WIDTH ? SIZE.leaderPhone : SIZE.leader);
