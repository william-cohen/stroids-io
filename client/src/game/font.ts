import { CanvasTextMetrics } from 'pixi.js';

/** The HUD font: Share Tech Mono 400 (#73), declared in style.css. */
export const FONT = 'Share Tech Mono';

/**
 * Measure fonts as Pixi 4 did, as the HUD's design (#73) was drawn: Pixi 8 takes a text's ascent
 * from the tallest glyph in "|ÉqÅM", a fraction of a pixel, so lines sit lower and blur. Pixi 4
 * scanned pixels on a canvas whose baseline was 1.4 × the width of "M", so its ascent was a whole
 * pixel count, cut at that baseline. (This cache replaces Pixi's, so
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
