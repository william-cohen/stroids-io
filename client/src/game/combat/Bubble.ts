import { Graphics, type Container } from 'pixi.js';
import { BUBBLE_RECHARGE_TICKS, type ShipState } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import type { Pose } from '../../predict/Predictor';

/**
 * The shield bubble on screen (#78): a ring round a ship while it is up, a burst when it takes a
 * bolt, a thin arc that fills while it is down, and a flicker as it comes back.
 *
 * This is a plain stand-in until #73 posts the final look: restyle it here (the numbers below and
 * `drawRing`). It is not spawn protection, which blinks the ship's own sprite; this is a ring
 * round the ship, in its own colour. What phase a ship's bubble is in is `bubblePhase`, from the
 * ship's state and the tick it is drawn at, so nothing about it is sent or predicted separately.
 */
const COLOR = 0x40e0ff;
const RING_R = 30;
/** The burst grows to this radius. */
const BURST_R = 56;
/** How long the burst takes (0.2 s), then the arc shows the recharge. */
export const POP_TICKS = 6;
/** The ring flickers back on over its last 0.3 s. */
export const RETURN_TICKS = 9;

export type BubblePhase = 'none' | 'up' | 'popping' | 'down' | 'returning';

/**
 * What a ship's bubble is doing at `tick` (fractional is fine) and how far through that phase it
 * is, 0 to 1. The pop is the tick the recharge began: `bubbleReadyTick` less BUBBLE_RECHARGE_TICKS.
 * A bubble that was never hit has `bubbleReadyTick` 0, which is long before any tick drawn.
 */
export function bubblePhase(s: Pick<ShipState, 'bubble' | 'bubbleReadyTick'>, tick: number): { phase: BubblePhase; progress: number } {
    if (!s.bubble) return { phase: 'none', progress: 0 };
    const ready = s.bubbleReadyTick;
    if (tick >= ready) return { phase: 'up', progress: 1 };
    const since = tick - (ready - BUBBLE_RECHARGE_TICKS);
    if (since < 0) return { phase: 'up', progress: 1 };
    if (since < POP_TICKS) return { phase: 'popping', progress: since / POP_TICKS };
    if (ready - tick <= RETURN_TICKS) return { phase: 'returning', progress: 1 - (ready - tick) / RETURN_TICKS };
    return { phase: 'down', progress: since / BUBBLE_RECHARGE_TICKS };
}

/** One bubble as drawn, for scripts (window.__stroids). */
export interface ShownBubble { id: number; phase: BubblePhase; progress: number }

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
            drawRing(g, own.x, own.y, b.phase, b.progress, nowMs);
            shown.push({ id: ownId, ...b });
        }
        for (const track of interp.values()) {
            if (!track.drawn || !track.pose.alive) continue;
            const b = bubblePhase(track.pose, interpTick);
            if (b.phase === 'none') continue;
            drawRing(g, track.pose.x, track.pose.y, b.phase, b.progress, nowMs);
            shown.push({ id: track.id, ...b });
        }
        this.shown = shown;
    }
}

function drawRing(g: Graphics, x: number, y: number, phase: BubblePhase, progress: number, nowMs: number): void {
    switch (phase) {
        case 'up': {
            const r = RING_R + Math.sin(nowMs / 250);
            g.circle(x, y, r).fill({ color: COLOR, alpha: 0.12 }).stroke({ width: 2, color: COLOR, alpha: 0.85 });
            break;
        }
        case 'popping':
            g.circle(x, y, RING_R + (BURST_R - RING_R) * progress).stroke({ width: 3, color: COLOR, alpha: 0.9 * (1 - progress) });
            break;
        case 'down':
            // A thin dim ring, and an arc round it that fills clockwise from the top as it recharges.
            g.circle(x, y, RING_R).stroke({ width: 1, color: COLOR, alpha: 0.15 });
            g.moveTo(x, y - RING_R);
            g.arc(x, y, RING_R, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * progress);
            g.stroke({ width: 2, color: COLOR, alpha: 0.5 });
            break;
        case 'returning':
            if (Math.floor(nowMs / 60) % 2 === 0) g.circle(x, y, RING_R).fill({ color: COLOR, alpha: 0.12 }).stroke({ width: 2, color: COLOR, alpha: 0.85 });
            else g.circle(x, y, RING_R).stroke({ width: 1, color: COLOR, alpha: 0.3 });
            break;
        case 'none':
            break;
    }
}
