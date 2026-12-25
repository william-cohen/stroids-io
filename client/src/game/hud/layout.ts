import { sat } from './draw';

/** Below this canvas width (CSS px) the HUD uses its phone layout. */
export const PHONE_WIDTH = 700;
/** Desktop margin and key box size. */
export const M = 24;
export const KEY = 26;

export const isPhone = (w: number): boolean => w < PHONE_WIDTH;

/**
 * Where the warning's first line sits: slot 0 at the top, or slot 1 lower down, where it goes
 * while a ship is in slot 0 (so the words never run through one).
 */
export const warnY = (w: number, h: number, slot = 0): number => (isPhone(w) ? 112 : Math.round(h * 0.12)) + slot * (isPhone(w) ? 150 : 130);

/** The warning's words, round its first line at `y`: half as wide as it may grow, and its two lines. */
export const warnRect = (w: number, y: number): Rect => (isPhone(w) ? [20, y - 22, w - 20, y + 50] : [w / 2 - 330, y - 30, w / 2 + 330, y + 56]);

/** The desktop corner block: name, score, the weapon rows, thrusters. */
export const cornerRect = (h: number): Rect => [0, h - M - KEY - 64 - 46, 400, h];

/** The desktop top 3: title, three rows and your own. */
export const top3Rect = (w: number): Rect => [w - M - 290, 0, w, 156];

/** Whether a circle at (x, y) of radius r touches rectangle `b`. */
export function circleInRect(b: Rect, x: number, y: number, r: number): boolean {
    const dx = Math.max(b[0] - x, 0, x - b[2]), dy = Math.max(b[1] - y, 0, y - b[3]);
    return dx * dx + dy * dy < r * r;
}

/** The death screen's words (its ring is left alone: the rock that got you shows there). */
export function deathRect(w: number, h: number): Rect {
    const ph = isPhone(w), cy = ph ? h / 2 - 20 : h / 2;
    return ph ? [16, cy + 72, w - 16, cy + 160] : [w / 2 - 300, cy + 84, w / 2 + 300, cy + 150];
}

export type Rect = [number, number, number, number];

/**
 * Rectangles (CSS px, x0 y0 x1 y1) where the HUD has text: the cone fades under them, and rocks
 * behind them are drawn fainter, so text never fights the game.
 */
export function quietRects(w: number, h: number, slot = 0, dead = false): Rect[] {
    const warn = warnRect(w, warnY(w, h, slot)), extra: Rect[] = dead ? [deathRect(w, h)] : [];
    if (isPhone(w)) return [[0, 0, 230, 110], [w - 260, 0, w, 66], [0, h - 200, w, h], warn, ...extra];
    return [[0, h - M - KEY - 64 - 40, 440, h], [w - M - 300, 0, w, 112], [w - 80, h - 80, w, h], warn, ...extra];
}

/**
 * How much of something drawn at screen (x, y) shows: 1 away from text, down to 0.12 inside a
 * text rectangle, fading over 36 px.
 */
export function quiet(rects: readonly Rect[], x: number, y: number): number {
    let m = 1;
    for (const [x0, y0, x1, y1] of rects) {
        const dx = Math.max(x0 - x, 0, x - x1);
        const dy = Math.max(y0 - y, 0, y - y1);
        if (dx > 36 || dy > 36) continue;
        m = Math.min(m, 0.12 + 0.88 * sat(Math.hypot(dx, dy) / 36));
    }
    return m;
}

/** A rock at screen (x, y) of radius r behind text is drawn at 40%. */
export function rockAlpha(rects: readonly Rect[], x: number, y: number, r: number): number {
    let m = quiet(rects, x, y);
    const k = r * 0.7;
    m = Math.min(m, quiet(rects, x + k, y), quiet(rects, x - k, y), quiet(rects, x, y + k), quiet(rects, x, y - k));
    return 0.4 + 0.6 * sat((m - 0.12) / 0.88);
}

/** A phone's notch and home bar, in CSS px (set by `readSafeArea`; 0 on a window with none). */
export const safe = { top: 0, right: 0, bottom: 0, left: 0 };

export interface ButtonRect { x: number; y: number; w: number; h: number }

/** The phone's six touch buttons: two weapons above three movement buttons, 14 px margin. */
export function phoneButtons(w: number, h: number): Record<'laser' | 'missile' | 'left' | 'right' | 'thrust', ButtonRect> {
    // 14 px from the edge, or clear of the notch and the home bar where they are bigger.
    const m = 14, l = Math.max(m, safe.left), r = Math.max(m, safe.right), b = Math.max(m, safe.bottom), bw = (w - l - r - 8) / 2;
    return {
        laser: { x: l, y: h - b - 62 - 8 - 54, w: bw, h: 54 },
        missile: { x: l + bw + 8, y: h - b - 62 - 8 - 54, w: bw, h: 54 },
        left: { x: l, y: h - b - 62, w: 66, h: 62 },
        right: { x: l + 74, y: h - b - 62, w: 66, h: 62 },
        thrust: { x: w - r - 126, y: h - b - 62, w: 126, h: 62 },
    };
}

/** How far in from each screen edge an edge pointer sits (more at the bottom of a phone, over the buttons). */
/** A phone's top edge pointers sit below the corner, the leader line and the warning. */
export const PHONE_TOP = 170;
/** A phone's bottom edge pointers, and the lowest a ring is drawn on its ship, sit this far up: clear of the buttons. */
export const PHONE_BOTTOM = 185;

/**
 * Where a pointer to screen point (tx, ty) sits on the screen's edge, inset, on the line from the
 * centre; `inside` when the point is on screen within the inset (`bottom` for that edge). An off-screen
 * point's pointer keeps `top` from the top, which may be lower than what counts as on screen.
 */
export function edgePoint(w: number, h: number, tx: number, ty: number, inset: number, bottom = inset, top = inset): { x: number; y: number; a: number; inside: boolean } {
    const cx = w / 2, cy = h / 2, dx = tx - cx, dy = ty - cy, a = Math.atan2(dy, dx);
    if (tx >= inset && tx <= w - inset && ty >= inset && ty <= h - bottom) return { x: tx, y: ty, a, inside: true };
    const sx = dx === 0 ? Infinity : (dx > 0 ? w - inset - cx : inset - cx) / dx;
    const sy = dy === 0 ? Infinity : (dy > 0 ? h - bottom - cy : top - cy) / dy;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s, a, inside: false };
}
