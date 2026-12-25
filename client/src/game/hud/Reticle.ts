import type { Container } from 'pixi.js';
import type { HudLock } from './HudState';
import { Label, Line, Shape, TAU, arc, boxS, clamp, dashRing, disc, easeOut, lerp, ln, measureText, namePieces, poly, polyF, pulse, ring, sat, xf } from './draw';
import { KEY, M, PHONE_BOTTOM, PHONE_TOP, edgePoint, isPhone, warnY, type Rect } from './layout';
import { PALETTE } from './palette';

const A = PALETTE.green;
const SNAP_S = 0.3;
const LOST_S = 0.3;

/**
 * Your lock on its target: a green dashed ring that closes in and fills dash by dash over the 2 s,
 * then snaps solid with four outward ticks (a white flash and a ring going out). Under it LOCKING
 * or LOCKED, or the pulsing `Q  FIRE` box once the laser is ready too, and the hit chance. Off
 * screen: an arrow at the edge with the chance. Lost: a grey dashed ring going out and fading.
 */
export class Reticle {
    private readonly dash: Shape;
    private readonly solid: Shape;
    private readonly snap: Shape;
    private readonly fire: Shape;
    private readonly lost: Shape;
    private readonly edgeArrow: Shape;
    private readonly edgeArc: Shape;
    private readonly name: Line;
    private readonly status: Label;
    private readonly hit: Label;
    private readonly edgeText: Label;
    /** The lock we drew last frame, and when it was first drawn complete. */
    private last: { kind: string; id: number; x: number; y: number; ship: boolean } | undefined;
    private lockedAtMs = -1;
    private lostAtMs = -1;
    private lostAt = { x: 0, y: 0 };

    constructor(parent: Container) {
        this.lost = new Shape(parent);
        this.dash = new Shape(parent);
        this.solid = new Shape(parent);
        this.snap = new Shape(parent);
        this.fire = new Shape(parent);
        this.edgeArrow = new Shape(parent);
        this.edgeArc = new Shape(parent);
        this.name = new Line(parent, 0.5);
        this.status = new Label(parent, 0.5, 0.5);
        this.hit = new Label(parent, 0.5, 0.5);
        this.edgeText = new Label(parent, 0.5, 0.5);
    }

    /**
     * `at` is the target's screen position (undefined: no lock), `armed` the laser ready and the
     * target in the cone (only then does a shot go), `shared` the target also locking you (its own ring sits outside ours),
     * `ptr` that attacker's pointer at the edge, if it has one (ours then goes round it: one pointer, not two side by side),
     * `slot` the warning's, `warn` its words' box while one shows (the name keeps off it).
     */
    draw(lock: HudLock | undefined, at: { x: number; y: number } | undefined, armed: boolean, shared: boolean, nowMs: number, w: number, h: number,
        ptr?: { x: number; y: number; a: number; sz: number }, slot = 0, warn?: Rect): void {
        const t = nowMs / 1000;
        if (!lock || !at) {
            if (this.last) {
                this.lostAtMs = nowMs;
                this.lostAt = { x: this.last.x, y: this.last.y };
                this.last = undefined;
            }
            this.hideLock();
            this.drawLost(nowMs);
            return;
        }
        if (!this.last || this.last.id !== lock.id || this.last.kind !== lock.kind) this.lockedAtMs = -1;
        this.last = { kind: lock.kind, id: lock.id, x: at.x, y: at.y, ship: lock.kind === 'ship' };
        this.lost.hide();
        if (lock.locked && this.lockedAtMs < 0) this.lockedAtMs = nowMs;
        if (!lock.locked) this.lockedAtMs = -1;

        const bottom = isPhone(w) ? PHONE_BOTTOM : 24;
        // A target that is locking you and has a pointer at the edge (its centre near it, on screen or not)
        // is the pointer: one mark for one ship, not a pointer and a ring with its words.
        const on = !ptr && at.x > 24 && at.x < w - 24 && at.y > 24 && at.y < h - bottom;
        if (!on) {
            this.hideOnTarget();
            // A target that is also locking you has its red pointer at the edge: ours sits inside it.
            this.drawEdge(lock, at, w, h, isPhone(w) ? PHONE_BOTTOM : 34, shared ? 80 : 34, ptr, slot);
            return;
        }
        this.edgeArrow.hide();
        this.edgeArc.hide();
        this.edgeText.hide();

        const p = lock.progress, k = lock.kind === 'ship' ? 1 : 0.72, r = lerp(44, 30, easeOut(p)) * k;
        const { x, y } = at;
        if (lock.locked) {
            this.dash.hide();
            this.solid.draw(r.toFixed(1), (g) => {
                ring(g, 0, 0, r, 2.5, A, 1);
                for (let i = 0; i < 4; i++) {
                    const a = (i * Math.PI) / 2 + Math.PI / 4;
                    ln(g, Math.cos(a) * (r + 3), Math.sin(a) * (r + 3), Math.cos(a) * (r + 12), Math.sin(a) * (r + 12), 2, A, 1);
                }
            }).position.set(x, y);
            const age = (nowMs - this.lockedAtMs) / 1000;
            if (age < SNAP_S) {
                this.snap.draw(Math.round(age * 120), (g) => {
                    if (age < 0.14) disc(g, 0, 0, r, PALETTE.white, 0.3 * (1 - age / 0.14));
                    ring(g, 0, 0, r + 24 * easeOut(age / SNAP_S), 2, A, 1 - age / SNAP_S);
                }).position.set(x, y);
            } else this.snap.hide();
        } else {
            this.solid.hide();
            this.snap.hide();
            const n = Math.ceil(p * 12), al = 0.4 + 0.6 * p;
            const g = this.dash.draw(`${n}|${r.toFixed(1)}|${al.toFixed(2)}`, (gg) => dashRing(gg, 0, 0, r, 12, 0.36, 0, 2.2, A, al, n));
            g.position.set(x, y);
            g.rotation = (t * 1.6) % TAU;
        }

        const tx = clamp(x, 64, w - 64), top = y - (shared ? 70 : r + 16);
        // Kept on screen: a target near the bottom still shows its chance. On a desktop, when the
        // words below would land on the corner block's rows, they and the name stack above instead.
        let ty = Math.min(y + (shared ? 50 : r) + 22, isPhone(w) ? h - 190 : h - 46), ny = top, hy = ty + 34;
        // On a phone, words that would reach the buttons do the same.
        if (isPhone(w) ? y + r + 22 + 44 > h - 150 : tx < 440 + 60 && ty + 44 > h - M - KEY - 104) {
            // All three above the ring, the chance nearest it (the corner block fades under the ring).
            hy = top - 4;
            ty = hy - 30;
            ny = ty - 28;
        }
        // No room above a target at the top edge: its name goes under the words instead. On a phone,
        // under the score and the top row, beside the ring, so the stack stays short (the warning is under it).
        // A name on the warning's words (both slots had something of yours on them) does the same.
        let nx = tx, nax = 0.5;
        const onWarn = !!warn && tx + 60 > warn[0] && tx - 60 < warn[2] && ny + 6 > warn[1] && ny - 10 < warn[3];
        if (isPhone(w) && (ny < 70 || onWarn)) {
            ny = y;
            nax = x > w / 2 ? 1 : 0;
            // Clear of the attacker's red ring (50) too, when the target is locking us.
            const gap = shared ? 64 : r + 16;
            nx = x > w / 2 ? x - gap : x + gap;
        } else if (ny < 14 || onWarn) ny = hy + 26;
        if (lock.name) this.name.set(namePieces(lock.name, A), { size: 13, ax: nax, ls: 0.5, a: 0.9 }, nx, ny);
        else this.name.hide();
        if (lock.locked && armed) {
            const al = 0.7 + 0.3 * pulse(t, 1.5);
            const g = this.fire.draw('box', (gg) => boxS(gg, -52, -12, 104, 24, 2, A, 1));
            g.position.set(tx, ty);
            g.alpha = al;
            this.status.set(isPhone(w) ? 'FIRE' : 'Q  FIRE', { size: 16, fill: A, ls: 2 }, tx, ty, al);
        } else {
            this.fire.hide();
            this.status.set(lock.locked ? 'LOCKED' : 'LOCKING', { size: 15, fill: A, ls: 2 }, tx, ty, lock.locked ? 1 : 0.85);
        }
        this.hit.set(`HIT ${lock.hit}%`, { size: 16, fill: A, ls: 1 }, tx, hy, lock.locked ? 1 : 0.75);
    }

    /** The arrow at the screen's edge for a target off screen, with its fill and the hit chance. */
    private drawEdge(lock: HudLock, at: { x: number; y: number }, w: number, h: number, bottom: number, inset: number, ptr: { x: number; y: number; a: number; sz: number } | undefined, slot: number): void {
        const col = lock.locked ? A : PALETTE.white;
        // HIT and the chance, as under a ring on screen: a bare "80%" read as a far ship's (#80's cold start).
        const txt = `HIT ${lock.hit}%`, style = { size: 15, fill: col, ls: 1, st: 3 }, half = measureText(txt, 15, 1) / 2;
        const put = (x: number, y: number) => this.edgeText.set(txt, style, clamp(x, half + 6, w - half - 6), clamp(y, 40, h - bottom - 6));
        if (ptr) {
            // The target is locking you and has its own pointer: our fill goes round it, our chance beside it.
            this.edgeArrow.hide();
            const R = ptr.sz + 12, p = Math.round(lock.progress * 60) / 60;
            this.edgeArc.draw(`r${R}|${p}|${col}`, (gg) => {
                ring(gg, 0, 0, R, 1.5, col, 0.35);
                arc(gg, 0, 0, R, -Math.PI / 2, -Math.PI / 2 + TAU * p, 3, col, 1);
            }).position.set(ptr.x, ptr.y);
            // Inward of a side pointer; beside one at the top or bottom (its name is under or over it).
            const side = Math.abs(Math.cos(ptr.a)) > 0.5, right = ptr.x < w / 2;
            // On a phone's side edge, over it (its name is under it): inward it would reach your own ring.
            if (side && isPhone(w)) put(ptr.x, ptr.y - R - 14);
            else put(side ? ptr.x - Math.cos(ptr.a) * (R + 10 + half) : ptr.x + (right ? 1 : -1) * (R + 10 + half), ptr.y);
            return;
        }
        const e = edgePoint(w, h, at.x, at.y, inset, bottom + inset - 34, isPhone(w) ? PHONE_TOP + inset - 34 : inset);
        // Below the warning on a desktop, as the attackers' pointers are.
        if (!isPhone(w) && Math.abs(e.x - w / 2) < 360) e.y = Math.max(e.y, warnY(w, h, slot) + 76 + inset - 34);
        const sz = 11;
        const tri = xf([sz, 0, -sz * 0.7, -sz * 0.85, -sz * 0.7, sz * 0.85], 0, 0);
        const g = this.edgeArrow.draw(lock.locked ? 1 : 0, (gg) => {
            poly(gg, tri, true, 2, col, 1);
            if (lock.locked) polyF(gg, tri, A, 0.9);
        });
        g.position.set(e.x, e.y);
        g.rotation = e.a;
        const p = Math.round(lock.progress * 60) / 60;
        this.edgeArc.draw(`${p}|${col}`, (gg) => arc(gg, 0, 0, sz + 8, -Math.PI / 2, -Math.PI / 2 + TAU * p, 3, col, 1)).position.set(e.x, e.y);
        // The hit chance inward of the arrow; on a phone's side edge above it, clear of your own ring.
        const phoneSide = isPhone(w) && Math.abs(Math.cos(e.a)) > 0.5;
        const d = 30 + (half - 8) * Math.abs(Math.cos(e.a));
        put(phoneSide ? e.x : e.x - Math.cos(e.a) * d, phoneSide ? e.y - 30 : e.y - Math.sin(e.a) * d);
    }

    private drawLost(nowMs: number): void {
        const u = sat((nowMs - this.lostAtMs) / 1000 / LOST_S);
        if (this.lostAtMs < 0 || u >= 1) {
            this.lost.hide();
            return;
        }
        this.lost.draw(Math.round(u * 40), (g) => dashRing(g, 0, 0, 32 + 30 * easeOut(u), 12, 0.36, 0, 2, 0x9db3a5, 1 - u)).position.set(this.lostAt.x, this.lostAt.y);
    }

    private hideOnTarget(): void {
        this.dash.hide();
        this.solid.hide();
        this.snap.hide();
        this.fire.hide();
        this.name.hide();
        this.status.hide();
        this.hit.hide();
    }

    private hideLock(): void {
        this.hideOnTarget();
        this.edgeArrow.hide();
        this.edgeArc.hide();
        this.edgeText.hide();
    }

    /** What it shows, for scripts. */
    get shown(): { status: string; hit: string } {
        return { status: this.status.t.visible ? this.status.t.text : '', hit: this.hit.t.visible ? this.hit.t.text : this.edgeText.t.visible ? this.edgeText.t.text : '' };
    }
}
