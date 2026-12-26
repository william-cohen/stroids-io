import type { Graphics } from 'pixi.js';
import { DropKind } from '@stroids/shared';
import { PALETTE } from '../hud/palette';

/**
 * How a drop looks: #73's design (BC1), in #98's colours (the soft green; the shield blue). Everything about the
 * look of a drop is in this file, so restyling it means changing only the glyphs, `COLORS` and
 * `drawDropIcon`.
 *
 * A drop is a 32-unit bracketed square with a faint fill, and a glyph in it; the name goes under it when
 * the drop is within `LABEL_RANGE` of the ship (the view's job, with `LABEL`). The five glyphs differ in
 * silhouette, so they read in greyscale as well as in colour:
 *   laser     a bolt with speed dashes      shield   a heater shield
 *   thrusters three chevrons                missile  a rocket on the diagonal
 *   points    a cut gem
 */
const GREEN = PALETTE.mine;
const BLUE = PALETTE.shield;
export const COLORS: Record<DropKind, number> = {
    [DropKind.Laser]: GREEN,
    [DropKind.Thrusters]: GREEN,
    [DropKind.Points]: GREEN,
    [DropKind.Shield]: BLUE,
    [DropKind.Missile]: GREEN,
};

/** What the icon is called under the drop. */
export const LABEL: Record<DropKind, string> = {
    [DropKind.Laser]: 'LASER',
    [DropKind.Thrusters]: 'THRUSTERS',
    [DropKind.Points]: 'POINTS',
    [DropKind.Shield]: 'SHIELD',
    [DropKind.Missile]: 'MISSILE',
};

/** Half the frame, in world units: bigger than a small rock, well inside the pickup reach (60). */
export const ICON_R = 16;
/** The name is shown when the drop is this near the ship (the centre of the screen). */
export const LABEL_RANGE = 280;
/** How far under the centre the name is. */
export const LABEL_DY = 26;
/** How long the outline that marks a new drop takes to spread, as a share of its emerging. */
const FLASH = 1;

type Pts = number[];

/** Transform a flat point list: scale `s`, turn by `rot`, move to (x, y). */
function xf(p: Pts, x: number, y: number, s: number, rot = 0): Pts {
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const out: Pts = [];
    for (let i = 0; i < p.length; i += 2) out.push(x + (p[i] * c - p[i + 1] * sn) * s, y + (p[i] * sn + p[i + 1] * c) * s);
    return out;
}

function ln(g: Graphics, x1: number, y1: number, x2: number, y2: number, w: number, c: number, a: number): void {
    g.moveTo(x1, y1).lineTo(x2, y2).stroke({ width: w, color: c, alpha: a, cap: 'round' });
}

function poly(g: Graphics, p: Pts, closed: boolean, w: number, c: number, a: number): void {
    g.poly(p, closed).stroke({ width: w, color: c, alpha: a, join: 'round', cap: 'round' });
}

function polyF(g: Graphics, p: Pts, c: number, a: number): void {
    g.poly(p, true).fill({ color: c, alpha: a });
}

/** The thrusters glyph's chevron `i` (0 the top), centred as the whole glyph is on (x, y): the corner lights one per level (#100). */
export function drawChevron(g: Graphics, i: number, x: number, y: number, s: number, c: number, a: number): void {
    const dy = (i - 1) * 6;
    poly(g, xf([-7, dy + 4, 0, dy - 3, 7, dy + 4], x, y, s), false, 2 * s, c, a);
}

/** The five glyphs, centred on (x, y), half-size 9 s. The corner draws the shield's and the thrusters' too (#100). */
export function drawGlyph(g: Graphics, kind: DropKind, x: number, y: number, s: number, c: number, a: number): void {
    const w = 2 * s;
    switch (kind) {
        case DropKind.Laser:
            ln(g, x - 9 * s, y, x + 3 * s, y, 2.6 * s, c, a);
            g.circle(x + 7 * s, y, 3 * s).fill({ color: c, alpha: a });
            ln(g, x - 9 * s, y - 5 * s, x - 3 * s, y - 5 * s, w * 0.8, c, a);
            ln(g, x - 9 * s, y + 5 * s, x - 3 * s, y + 5 * s, w * 0.8, c, a);
            break;
        case DropKind.Shield:
            poly(g, xf([-7, -8, 7, -8, 7, -1, 0, 9, -7, -1], x, y, s), true, w, c, a);
            ln(g, x, y - 8 * s, x, y + 6 * s, w * 0.6, c, a * 0.7);
            break;
        case DropKind.Thrusters:
            for (let i = 0; i < 3; i++) drawChevron(g, i, x, y, s, c, a);
            break;
        case DropKind.Missile: {
            const r = -Math.PI / 4;
            polyF(g, xf([10, 0, 3, -3.2, -5, -3.2, -5, 3.2, 3, 3.2], x, y, s, r), c, a);
            polyF(g, xf([-4, -3.2, -9, -7, -9, -3.2], x, y, s, r), c, a);
            polyF(g, xf([-4, 3.2, -9, 7, -9, 3.2], x, y, s, r), c, a);
            const t = xf([-6, 0, -11, 0], x, y, s, r);
            ln(g, t[0], t[1], t[2], t[3], w * 0.8, c, a * 0.6);
            break;
        }
        case DropKind.Points:
            poly(g, xf([0, -9, 8, -2, 0, 9, -8, -2], x, y, s), true, w, c, a);
            ln(g, x - 8 * s, y - 2 * s, x + 8 * s, y - 2 * s, w * 0.6, c, a * 0.7);
            break;
    }
}

/** Four corner brackets of a square of half-size `s`, arms `arm` long. */
function brackets(g: Graphics, x: number, y: number, s: number, arm: number, w: number, c: number, a: number): void {
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        poly(g, [x + sx * s, y + sy * (s - arm), x + sx * s, y + sy * s, x + sx * (s - arm), y + sy * s], false, w, c, a);
    }
}

/**
 * Draw drop `kind` centred on (x, y), `emerge` from 0 to 1 as it opens (it grows from 0.6 to full size and
 * an outline spreads from it, so it doesn't pop in), `alpha` for a blink or a flight and `size` to shrink it on the way.
 */
export function drawDropIcon(g: Graphics, kind: DropKind, x: number, y: number, emerge: number, alpha: number, size = 1): void {
    const u = Math.min(1, Math.max(0, emerge));
    const e = 1 - (1 - u) * (1 - u);
    const sc = (0.6 + 0.4 * e) * size;
    const s = ICON_R * sc;
    const c = COLORS[kind];
    g.rect(x - s, y - s, 2 * s, 2 * s).fill({ color: c, alpha: 0.08 * alpha });
    brackets(g, x, y, s, 7 * sc, 2, c, alpha);
    drawGlyph(g, kind, x, y, 0.9 * sc, c, alpha);
    if (u < FLASH) {
        const o = s + 20 * (1 - e);
        g.rect(x - o, y - o, 2 * o, 2 * o).stroke({ width: 2, color: c, alpha: alpha * (1 - e) });
    }
}
