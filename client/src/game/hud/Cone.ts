import type { Container, Graphics } from 'pixi.js';
import { LOCK_ARC, LOCK_RANGE, angleToRadians } from '@stroids/shared';
import { Shape, arc, ln } from './draw';
import { quiet, quietRects } from './layout';
import { PALETTE } from './palette';

/** The server's own lock rule: 30° each side of the nose, out to LOCK_RANGE. The edges are where `inArc` starts and stops. */
export const HALF = angleToRadians(LOCK_ARC);
/** How strong the dots are: at rest, something lockable inside, locking, locked. */
const ALPHA = { idle: 0.32, candidate: 0.48, locking: 0.55, locked: 0.6 } as const;
export type ConeMode = keyof typeof ALPHA;

/**
 * Where you can lock, always on (#98, Quiet): each edge a line of dots from 30 px out, and a dashed
 * arc at the range. No fill. It brightens once something lockable is inside, and under text it
 * fades to 12%. It is rebuilt only when the ship turns, the state changes or the screen does.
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
        this.shape.draw(key, (g) => paint(g, x, y, angle, scale * LOCK_RANGE, ALPHA[mode], quietRects(w, h, slot)));
    }

    hide(): void {
        this.shape.hide();
    }
}

function paint(g: Graphics, x: number, y: number, a: number, range: number, k: number, rects: ReturnType<typeof quietRects>): void {
    const A = PALETTE.mine, q = (px: number, py: number) => quiet(rects, px, py);
    for (const s of [-1, 1]) {
        const an = a + s * HALF, c = Math.cos(an), sn = Math.sin(an);
        for (let d = 30; d < range; d += 9) {
            const x1 = x + c * d, y1 = y + sn * d, m = q(x1, y1);
            if (m > 0.02) ln(g, x1, y1, x + c * Math.min(d + 3.5, range), y + sn * Math.min(d + 3.5, range), 2, A, k * m);
        }
    }
    const N = 48;
    for (let i = 0; i < N; i += 2) {
        const a0 = a - HALF + (i / N) * 2 * HALF, a1 = a - HALF + ((i + 1) / N) * 2 * HALF;
        const m = q(x + Math.cos((a0 + a1) / 2) * range, y + Math.sin((a0 + a1) / 2) * range);
        if (m > 0.02) arc(g, x, y, range, a0, a1 + 0.002, 1.5, A, k * m);
    }
}
