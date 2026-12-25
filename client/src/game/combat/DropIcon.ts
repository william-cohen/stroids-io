import type { Graphics } from 'pixi.js';
import { DropKind } from '@stroids/shared';

/**
 * How a drop looks: plain shapes until the design issue (#73) posts the final icons. Everything about
 * the look of a drop is in this file, so restyling it means changing only `ICONS` (and `COLORS`).
 *
 * Each kind has its own shape as well as its own colour (they must be told apart without colour):
 *   laser     three bars side by side, like a triple shot
 *   thrusters two chevrons, pointing the way you'd fly
 *   points    a diamond
 *   shield    a ring with a hexagon in it
 *   missile   a pointed body with two fins
 */
export const COLORS: Record<DropKind, number> = {
    [DropKind.Laser]: 0xff5a5a,
    [DropKind.Thrusters]: 0xffb000,
    [DropKind.Points]: 0xffffff,
    [DropKind.Shield]: 0x4aa8ff,
    [DropKind.Missile]: 0xc77dff,
};

/** What the icon is called in notes and for scripts. */
export const NAMES: Record<DropKind, string> = {
    [DropKind.Laser]: 'Laser',
    [DropKind.Thrusters]: 'Thrusters',
    [DropKind.Points]: 'Points',
    [DropKind.Shield]: 'Shield',
    [DropKind.Missile]: 'Missile',
};

/** Radius of the icon's frame, in world units: bigger than a small rock, smaller than the pickup reach. */
export const ICON_R = 18;

type Draw = (g: Graphics, x: number, y: number, r: number) => void;

const ICONS: Record<DropKind, Draw> = {
    [DropKind.Laser]: (g, x, y, r) => {
        for (const dx of [-0.42, 0, 0.42]) {
            g.moveTo(x + dx * r, y - r * 0.55);
            g.lineTo(x + dx * r, y + r * 0.55);
        }
    },
    [DropKind.Thrusters]: (g, x, y, r) => {
        for (const dx of [-0.35, 0.3]) {
            g.moveTo(x + (dx - 0.3) * r, y - r * 0.5);
            g.lineTo(x + (dx + 0.3) * r, y);
            g.lineTo(x + (dx - 0.3) * r, y + r * 0.5);
        }
    },
    [DropKind.Points]: (g, x, y, r) => {
        g.poly([x, y - r * 0.6, x + r * 0.6, y, x, y + r * 0.6, x - r * 0.6, y], true);
    },
    [DropKind.Shield]: (g, x, y, r) => {
        const pts: number[] = [];
        for (let i = 0; i < 6; i++) pts.push(x + Math.cos((i * Math.PI) / 3) * r * 0.55, y + Math.sin((i * Math.PI) / 3) * r * 0.55);
        g.poly(pts, true);
    },
    [DropKind.Missile]: (g, x, y, r) => {
        g.moveTo(x, y - r * 0.7);
        g.lineTo(x + r * 0.22, y + r * 0.3);
        g.lineTo(x + r * 0.55, y + r * 0.7);
        g.lineTo(x, y + r * 0.45);
        g.lineTo(x - r * 0.55, y + r * 0.7);
        g.lineTo(x - r * 0.22, y + r * 0.3);
        g.closePath();
    },
};

/**
 * Draw drop `kind` centred on (x, y): a round frame and its glyph, at `scale` (1 is ICON_R) and `alpha`.
 * `spin` turns the glyph's frame a little (radians), for life.
 */
export function drawDropIcon(g: Graphics, kind: DropKind, x: number, y: number, scale: number, alpha: number): void {
    const r = ICON_R * scale;
    const color = COLORS[kind];
    g.circle(x, y, r).fill({ color: 0x000000, alpha: 0.55 * alpha });
    g.circle(x, y, r).stroke({ width: 2, color, alpha });
    ICONS[kind](g, x, y, r);
    g.stroke({ width: 2, color, alpha });
}
