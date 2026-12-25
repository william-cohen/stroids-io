import type { Container } from 'pixi.js';
import { LOCK_ARC, LOCK_RANGE, angleToRadians } from '@stroids/shared';
import { Shape, arc, ln, polyF } from './draw';
import { isPhone, quiet, quietRects } from './layout';
import { PALETTE } from './palette';

/** The server's own lock rule: 30° each side of the nose, out to LOCK_RANGE. The edges are where `inArc` starts and stops. */
export const HALF = angleToRadians(LOCK_ARC);
/** Edge and fill alpha per state: idle, something lockable inside, locking, locked. */
const EDGE = { idle: 0.34, candidate: 0.44, locking: 0.55, locked: 0.75 } as const;
const FILL = { idle: 0.05, candidate: 0.07, locking: 0.09, locked: 0.12 } as const;
export type ConeMode = keyof typeof EDGE;

/**
 * Where you can lock, always on: two solid edges from 30 px out, ticks at 200 and 400, a solid
 * arc at the range, and a faint fill. Under text it fades to 12%. It is rebuilt only when the
 * ship turns, the state changes or the screen does; flying straight it is the same object.
 */
export class Cone {
    private readonly shape: Shape;

    constructor(parent: Container) {
        this.shape = new Shape(parent);
    }

    /** Draw round screen (x, y), nose at `angle` radians, at `scale` px per world unit. */
    draw(x: number, y: number, angle: number, scale: number, mode: ConeMode, w: number, h: number, slot = 0): void {
        // A thousandth of a radian is a third of a pixel at the far edge.
        const key = `${Math.round(angle * 1000)}|${mode}|${Math.round(x)}|${Math.round(y)}|${scale.toFixed(3)}|${w}|${h}|${slot}`;
        this.shape.draw(key, (g) => paint(g, x, y, angle, scale * LOCK_RANGE, mode, quietRects(w, h, slot), isPhone(w) ? 0.6 : 1));
    }

    hide(): void {
        this.shape.hide();
    }
}

/** `fill` scales the fill: on a phone the cone covers half the screen, so its fill is lighter. */
function paint(g: import('pixi.js').Graphics, x: number, y: number, a: number, range: number, mode: ConeMode, rects: ReturnType<typeof quietRects>, fill: number): void {
    const A = PALETTE.green, k = EDGE[mode], f = FILL[mode] * fill, q = (px: number, py: number) => quiet(rects, px, py);
    const pts = [x, y];
    for (let i = 0; i <= 24; i++) {
        const an = a - HALF + (i / 24) * 2 * HALF;
        pts.push(x + Math.cos(an) * range, y + Math.sin(an) * range);
    }
    polyF(g, pts, A, f);
    for (const s of [-1, 1]) {
        const an = a + s * HALF, c = Math.cos(an), sn = Math.sin(an);
        for (let d = 30; d < range; d += 10) {
            const x1 = x + c * d, y1 = y + sn * d, m = q(x1, y1);
            if (m > 0.02) ln(g, x1, y1, x + c * Math.min(d + 10.5, range), y + sn * Math.min(d + 10.5, range), 1.5, A, k * m);
        }
        for (const d0 of [200, 400]) {
            const d = (d0 / LOCK_RANGE) * range, m = q(x + c * d, y + sn * d);
            ln(g, x + c * d - sn * 5 * s, y + sn * d + c * 5 * s, x + c * d + sn * 5 * s, y + sn * d - c * 5 * s, 1.5, A, (k + 0.1) * m);
        }
    }
    const N = 48;
    for (let i = 0; i < N; i++) {
        const a0 = a - HALF + (i / N) * 2 * HALF, a1 = a - HALF + ((i + 1) / N) * 2 * HALF;
        const m = q(x + Math.cos((a0 + a1) / 2) * range, y + Math.sin((a0 + a1) / 2) * range);
        if (m > 0.02) arc(g, x, y, range, a0, a1 + 0.002, 2, A, (k + 0.1) * m);
    }
}
