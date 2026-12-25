import { Container, Graphics, Text, TextStyle } from 'pixi.js';
import { FONT } from '../font';
import { PALETTE } from './palette';

export const TAU = Math.PI * 2;
export const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));
export const sat = (v: number): number => clamp(v, 0, 1);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const easeOut = (t: number): number => 1 - Math.pow(1 - sat(t), 3);
/** 0 to 1 and back, `hz` times a second. */
export const pulse = (tSec: number, hz: number): number => 0.5 + 0.5 * Math.sin(tSec * hz * TAU);
/** 1,240 */
export const fmt = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// --- Graphics: the spec's helpers (looks4.js / core.js), on Pixi 8 ---
export const ln = (g: Graphics, x1: number, y1: number, x2: number, y2: number, w: number, c: number, a = 1): void => {
    g.moveTo(x1, y1).lineTo(x2, y2).stroke({ width: w, color: c, alpha: a });
};
export const ring = (g: Graphics, x: number, y: number, r: number, w: number, c: number, a = 1): void => {
    g.circle(x, y, r).stroke({ width: w, color: c, alpha: a });
};
export const disc = (g: Graphics, x: number, y: number, r: number, c: number, a = 1): void => {
    g.circle(x, y, r).fill({ color: c, alpha: a });
};
export const box = (g: Graphics, x: number, y: number, w: number, h: number, c: number, a = 1): void => {
    g.rect(x, y, w, h).fill({ color: c, alpha: a });
};
export const boxS = (g: Graphics, x: number, y: number, w: number, h: number, sw: number, c: number, a = 1): void => {
    g.rect(x, y, w, h).stroke({ width: sw, color: c, alpha: a });
};
/** An arc from a0 to a1 (radians; 0 is right, increasing is clockwise on screen). */
export function arc(g: Graphics, x: number, y: number, r: number, a0: number, a1: number, w: number, c: number, a = 1): void {
    if (Math.abs(a1 - a0) < 0.002) return;
    g.moveTo(x + Math.cos(a0) * r, y + Math.sin(a0) * r).arc(x, y, r, a0, a1, a1 < a0).stroke({ width: w, color: c, alpha: a });
}
export function poly(g: Graphics, pts: number[], close: boolean, w: number, c: number, a = 1): void {
    if (close) {
        g.poly(pts, true).stroke({ width: w, color: c, alpha: a });
        return;
    }
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.stroke({ width: w, color: c, alpha: a });
}
export const polyF = (g: Graphics, pts: number[], c: number, a = 1): void => {
    g.poly(pts, true).fill({ color: c, alpha: a });
};
/** Rotate, scale and move a flat point list. */
export function xf(pts: number[], x: number, y: number, s = 1, rot = 0): number[] {
    const co = Math.cos(rot), si = Math.sin(rot), out: number[] = [];
    for (let i = 0; i < pts.length; i += 2) out.push(x + (pts[i] * co - pts[i + 1] * si) * s, y + (pts[i] * si + pts[i + 1] * co) * s);
    return out;
}
/** A dashed circle: `n` dashes of `span` radians from `a0`, the first `upTo` of them. */
export function dashRing(g: Graphics, x: number, y: number, r: number, n: number, span: number, a0: number, w: number, c: number, a = 1, upTo = n): void {
    for (let i = 0; i < upTo; i++) {
        const s = a0 + (i / n) * TAU;
        arc(g, x, y, r, s, s + span, w, c, a);
    }
}
/** Four solid triangles pointing in at (x, y): the mark of something that can kill you. */
export function inward(g: Graphics, x: number, y: number, r: number, c: number): void {
    for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        polyF(g, xf([-2, 0, 9, -6, 9, 6], x + Math.cos(a) * (r + 3), y + Math.sin(a) * (r + 3), 1, a + Math.PI), c, 1);
    }
}

/** The item glyphs (core.js), centred on (x, y), half-size 9 × s. */
export type GlyphKind = 'laser' | 'shield' | 'thrusters' | 'missile' | 'points';
export function glyph(g: Graphics, kind: GlyphKind, x: number, y: number, s: number, c: number, a = 1): void {
    const w = 2 * s;
    switch (kind) {
        case 'laser':
            ln(g, x - 9 * s, y, x + 3 * s, y, 2.6 * s, c, a);
            disc(g, x + 7 * s, y, 3 * s, c, a);
            ln(g, x - 9 * s, y - 5 * s, x - 3 * s, y - 5 * s, w * 0.8, c, a);
            ln(g, x - 9 * s, y + 5 * s, x - 3 * s, y + 5 * s, w * 0.8, c, a);
            break;
        case 'shield':
            poly(g, xf([-7, -8, 7, -8, 7, -1, 0, 9, -7, -1], x, y, s), true, w, c, a);
            ln(g, x, y - 8 * s, x, y + 6 * s, w * 0.6, c, a * 0.7);
            break;
        case 'thrusters':
            for (const dy of [-6, 0, 6]) poly(g, xf([-7, dy + 4, 0, dy - 3, 7, dy + 4], x, y, s), false, w, c, a);
            break;
        case 'missile': {
            const r = -Math.PI / 4;
            polyF(g, xf([10, 0, 3, -3.2, -5, -3.2, -5, 3.2, 3, 3.2], x, y, s, r), c, a);
            polyF(g, xf([-4, -3.2, -9, -7, -9, -3.2], x, y, s, r), c, a);
            polyF(g, xf([-4, 3.2, -9, 7, -9, 3.2], x, y, s, r), c, a);
            const [x1, y1, x2, y2] = xf([-6, 0, -11, 0], x, y, s, r);
            ln(g, x1, y1, x2, y2, w * 0.8, c, a * 0.6);
            break;
        }
        case 'points':
            poly(g, xf([0, -9, 8, -2, 0, 9, -8, -2], x, y, s), true, w, c, a);
            ln(g, x - 8 * s, y - 2 * s, x + 8 * s, y - 2 * s, w * 0.6, c, a * 0.7);
            break;
    }
}

// --- text ---

/** How a piece of text looks. `st` is the black outline's width. */
export interface TextLook { size: number; fill: number; ls?: number; st?: number }

const styles = new Map<string, TextStyle>();
function styleFor(o: TextLook): TextStyle {
    const key = `${o.size}|${o.fill}|${o.ls ?? 0}|${o.st ?? 0}`;
    let s = styles.get(key);
    if (!s) {
        s = new TextStyle({
            fontFamily: FONT, fontSize: o.size, fill: o.fill, letterSpacing: o.ls ?? 0,
            stroke: o.st ? { color: 0x000000, width: o.st, join: 'round' } : undefined,
        });
        styles.set(key, s);
    }
    return s;
}

/**
 * One piece of text the HUD keeps: its string and style are set only when they change (Pixi then
 * redraws its texture); moving and fading it costs nothing.
 */
export class Label {
    readonly t: Text;
    private key = '';

    constructor(parent: Container, ax = 0, ay = 0) {
        this.t = new Text({ text: '', style: styleFor({ size: 12, fill: 0xffffff }) });
        this.t.anchor.set(ax, ay);
        this.t.visible = false;
        parent.addChild(this.t);
    }

    /** Show `s` in look `o` at (x, y). */
    set(s: string, o: TextLook, x: number, y: number, a = 1): this {
        const key = `${o.size}|${o.fill}|${o.ls ?? 0}|${o.st ?? 0}`;
        if (key !== this.key) {
            this.t.style = styleFor(o);
            this.key = key;
        }
        if (this.t.text !== s) this.t.text = s;
        this.t.position.set(Math.round(x), Math.round(y));
        this.t.alpha = a;
        this.t.visible = a > 0.01 && s !== '';
        return this;
    }

    hide(): void {
        this.t.visible = false;
    }

    /** Gone for good: out of its container, with its texture. */
    destroy(): void {
        this.t.destroy(true);
    }

    get width(): number {
        return this.t.visible ? this.t.width : 0;
    }
}

/** A name split so a `[bot] ` prefix is drawn dimmer than the name, which reads first. */
export function splitBot(name: string): [string, string] {
    return name.startsWith('[bot] ') ? ['[bot] ', name.slice(6)] : ['', name];
}

/**
 * Text in coloured pieces on one line (the `segs` of the spec), shrinking to fit `maxW` if given.
 * Each piece is its own Label, kept from frame to frame.
 */
export class Line {
    private readonly parts: Label[] = [];
    private readonly measure = new Map<string, number>();

    constructor(private readonly parent: Container, private readonly ay = 0) {}

    /**
     * `pieces` are [text, colour, alpha] in order; `ax` 0 left, 0.5 centre, 1 right of x.
     */
    set(pieces: ReadonlyArray<readonly [string, number, number?]>, o: { size: number; ls?: number; st?: number; maxW?: number; ax?: number; a?: number }, x: number, y: number): void {
        while (this.parts.length < pieces.length) this.parts.push(new Label(this.parent, 0, this.ay));
        let size = o.size, ls = o.ls ?? 1;
        let total = this.widthOf(pieces, size, ls);
        if (o.maxW && total > o.maxW) {
            const k = o.maxW / total;
            size = Math.max(10, Math.floor(size * k));
            ls *= k;
            total = this.widthOf(pieces, size, ls);
        }
        let cx = x - total * (o.ax ?? 0);
        for (let i = 0; i < this.parts.length; i++) {
            const p = pieces[i];
            if (!p) {
                this.parts[i].hide();
                continue;
            }
            this.parts[i].set(p[0], { size, fill: p[1], ls, st: o.st }, cx, y, (o.a ?? 1) * (p[2] ?? 1));
            cx += this.textWidth(p[0], size, ls);
        }
    }

    hide(): void {
        for (const p of this.parts) p.hide();
    }

    /** Gone for good (a tag whose ship went): its texts leave the container with their textures. */
    destroy(): void {
        for (const p of this.parts) p.destroy();
        this.parts.length = 0;
    }

    private widthOf(pieces: ReadonlyArray<readonly [string, number, number?]>, size: number, ls: number): number {
        let w = 0;
        for (const p of pieces) w += this.textWidth(p[0], size, ls);
        return w;
    }

    /** Width of `s` as drawn, cached: Share Tech Mono is monospaced, but measuring is cheap to keep. */
    private textWidth(s: string, size: number, ls: number): number {
        const key = `${s}|${size}|${ls}`;
        let w = this.measure.get(key);
        if (w === undefined) {
            w = measureText(s, size, ls);
            if (this.measure.size > 64) this.measure.clear();
            this.measure.set(key, w);
        }
        return w;
    }
}

let ctx: CanvasRenderingContext2D | null | undefined;
/** The width of `s` at `size` px with `ls` letter spacing, as Pixi will draw it. */
export function measureText(s: string, size: number, ls: number): number {
    if (ctx === undefined) ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return s.length * size * 0.5;
    ctx.font = `${size}px "${FONT}"`;
    return ctx.measureText(s).width + ls * s.length;
}

/** A name in one colour with its `[bot] ` prefix at 70%. */
export function namePieces(name: string, fill: number): Array<[string, number, number?]> {
    const [bot, rest] = splitBot(name);
    return bot ? [[bot, fill, 0.7], [rest, fill]] : [[rest, fill]];
}

/** The outlined key box (k × k); filled green when `filled`. Its letter is a Label of the caller's. */
export function keycap(g: Graphics, x: number, y: number, k: number, col: number, filled: boolean, a = 1): void {
    if (filled) box(g, x, y, k, k, PALETTE.green, a);
    boxS(g, x + 0.75, y + 0.75, k - 1.5, k - 1.5, 1.5, filled ? PALETTE.green : col, a);
}

/**
 * A Graphics that is drawn again only when its key changes: everything else (moving, turning,
 * fading) is done on the object. The HUD's rule: no path is rebuilt that hasn't changed.
 */
export class Shape {
    readonly g = new Graphics();
    private key: string | number | undefined;
    /** Rebuilds since it was made, for the frame-cost check. */
    static rebuilds = 0;

    constructor(parent: Container) {
        parent.addChild(this.g);
    }

    /** Draw with `paint` if `key` differs from last time; show it either way. */
    draw(key: string | number, paint: (g: Graphics) => void): Graphics {
        if (key !== this.key) {
            this.key = key;
            this.g.clear();
            paint(this.g);
            Shape.rebuilds++;
        }
        this.g.visible = true;
        return this.g;
    }

    hide(): void {
        this.g.visible = false;
    }
}
