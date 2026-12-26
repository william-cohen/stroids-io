import { Graphics, type Container } from 'pixi.js';
import { BUBBLE_RECHARGE_TICKS, type ShipState } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import type { Pose } from '../../predict/Predictor';
import { PALETTE } from '../hud/palette';

/**
 * The shield bubble on screen (#78), as #73 settled it: a 34 px blue hexagon (the one blue, #100) that turns slowly; when
 * it takes a bolt it flashes white for 0.25 s; while it is down its outline refills in six pieces
 * over its recharge (5 s); when it comes back a hexagon expands 22 px and fades over 0.4 s. It is not spawn
 * protection, which blinks the ship's own sprite. What phase a ship's bubble is in is `bubblePhase`,
 * from the ship's state and the tick it is drawn at, so nothing about it is sent or predicted
 * separately.
 */
const BLUE = PALETTE.shield;
const HEX_R = 34;
/** The hit flash (0.25 s), the white of it, then the refill arc shows the recharge. */
export const POP_TICKS = 7.5;
/** The coming-back hexagon expands over this long (0.4 s). */
export const BACK_TICKS = 12;
const EXPAND = 22;
/** Turns at 0.3 rad/s. */
const TURN = 0.3;

export type BubblePhase = 'none' | 'up' | 'popping' | 'down';

/**
 * What a ship's bubble is doing at `tick` (fractional is fine): its phase, how far through it
 * (`progress`, 0 to 1; the refill while down), and `back`, how far the coming-back hexagon has
 * grown (0 to 1; 1 when there is none). The pop is the tick the recharge began: `bubbleReadyTick`
 * less BUBBLE_RECHARGE_TICKS. A bubble that was never hit has `bubbleReadyTick` 0: no pop, no return.
 */
export function bubblePhase(
    s: Pick<ShipState, 'bubble' | 'bubbleReadyTick'>, tick: number,
): { phase: BubblePhase; progress: number; back: number } {
    if (!s.bubble) return { phase: 'none', progress: 0, back: 1 };
    const ready = s.bubbleReadyTick;
    if (tick >= ready) return { phase: 'up', progress: 1, back: ready > 0 ? Math.min(1, (tick - ready) / BACK_TICKS) : 1 };
    const since = tick - (ready - BUBBLE_RECHARGE_TICKS);
    if (since < 0) return { phase: 'up', progress: 1, back: 1 };
    if (since < POP_TICKS) return { phase: 'popping', progress: since / POP_TICKS, back: 1 };
    return { phase: 'down', progress: since / BUBBLE_RECHARGE_TICKS, back: 1 };
}

/** One bubble as drawn, for scripts (window.__stroids). */
export interface ShownBubble { id: number; phase: BubblePhase; progress: number; back: number }

/** Every visible ship's bubble, drawn with one Graphics in the camera's world. */
export class BubbleView {
    private readonly g = new Graphics();
    shown: ShownBubble[] = [];

    constructor(camera: Container) {
        camera.addChild(this.g);
    }

    clear(): void {
        this.g.clear();
        this.shown = [];
    }

    /**
     * Draw one frame. Our ship is at the predicted `tick` and with `own`'s pose; the others at their
     * interp pose and `interpTick`, the moment each is drawn at.
     */
    draw(own: Pose, ownId: number, interp: Interpolator, tick: number, interpTick: number, nowMs: number): void {
        const g = this.g;
        g.clear();
        const shown: ShownBubble[] = [];
        if (own.alive && own.bubble) {
            const b = bubblePhase({ bubble: true, bubbleReadyTick: own.bubbleReadyTick ?? 0 }, tick);
            drawHex(g, own.x, own.y, b, nowMs);
            shown.push({ id: ownId, ...b });
        }
        for (const track of interp.values()) {
            if (!track.drawn || !track.pose.alive) continue;
            const b = bubblePhase(track.pose, interpTick);
            if (b.phase === 'none') continue;
            drawHex(g, track.pose.x, track.pose.y, b, nowMs);
            shown.push({ id: track.id, ...b });
        }
        this.shown = shown;
    }
}

/** A hexagon's corners, flat, turned by `rot`. */
function hex(x: number, y: number, r: number, rot: number): number[] {
    const p: number[] = [];
    for (let i = 0; i < 6; i++) p.push(x + Math.cos(rot + (i * Math.PI) / 3) * r, y + Math.sin(rot + (i * Math.PI) / 3) * r);
    return p;
}

/** `c` moved `k` (0..1) of the way to white. */
function toWhite(c: number, k: number): number {
    const ch = (v: number) => Math.round(v + (255 - v) * k);
    return (ch((c >> 16) & 255) << 16) | (ch((c >> 8) & 255) << 8) | ch(c & 255);
}

export function drawHex(g: Graphics, x: number, y: number, b: { phase: BubblePhase; progress: number; back: number }, nowMs: number): void {
    const rot = (nowMs / 1000) * TURN;
    switch (b.phase) {
        case 'up':
            g.poly(hex(x, y, HEX_R, rot)).fill({ color: BLUE, alpha: 0.06 }).stroke({ width: 1.5, color: BLUE, alpha: 0.9 });
            if (b.back < 1) {
                const e = 1 - (1 - b.back) * (1 - b.back);
                g.poly(hex(x, y, HEX_R + EXPAND * e, rot)).stroke({ width: 2, color: BLUE, alpha: 1 - b.back });
            }
            break;
        case 'popping': {
            // Took a bolt: the same hexagon, flashing white.
            const flash = 1 - b.progress;
            g.poly(hex(x, y, HEX_R, rot)).fill({ color: BLUE, alpha: 0.06 + 0.2 * flash }).stroke({ width: 1.5 + 2 * flash, color: toWhite(BLUE, flash), alpha: 0.9 });
            break;
        }
        case 'down': {
            // A faint broken outline, refilled one side at a time over the recharge.
            const h = hex(x, y, HEX_R, 0);
            const at = (i: number, u: number): [number, number] => {
                const j = (i + 1) % 6;
                return [h[i * 2] + (h[j * 2] - h[i * 2]) * u, h[i * 2 + 1] + (h[j * 2 + 1] - h[i * 2 + 1]) * u];
            };
            for (let i = 0; i < 6; i++) {
                const [x1, y1] = at(i, 0.2);
                const [x2, y2] = at(i, 0.4);
                g.moveTo(x1, y1).lineTo(x2, y2);
            }
            g.stroke({ width: 1.5, color: BLUE, alpha: 0.3 });
            const n = b.progress * 6;
            for (let i = 0; i < 6; i++) {
                const u = Math.max(0, Math.min(1, n - i));
                if (u <= 0) continue;
                const [x2, y2] = at(i, u);
                g.moveTo(h[i * 2], h[i * 2 + 1]).lineTo(x2, y2);
            }
            g.stroke({ width: 2, color: BLUE, alpha: 0.9 });
            break;
        }
        case 'none':
            break;
    }
}
