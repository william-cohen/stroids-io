import type { Container, Graphics } from 'pixi.js';
import type { HudLock } from './HudState';
import { Label, Shape, TAU, arc, clamp, dashRing, easeOut, lerp, ln, measureText, poly, polyF, pulse, ring, sat, xf } from './draw';
import { PHONE_BOTTOM, PHONE_TOP, edgePoint, isPhone, warnY } from './layout';
import { PALETTE } from './palette';

const A = PALETTE.mine;
const SNAP_S = 0.3;
const LOST_S = 0.3;
/** The missile's gauge: from lower left (150°, y down), clockwise over the top, to lower right (30°): 240°. */
const GAUGE_FROM = (5 * Math.PI) / 6;
const GAUGE_SPAN = (4 * Math.PI) / 3;

/**
 * Your lock on its target (#98, Quiet), which is the weapons' charge (#111): a thin dashed ring that
 * closes in and fills dash by dash over the 2 s, then snaps solid with four short ticks (a ring
 * going out): the laser can fire. With a launcher, on a ship, a finer arc outside it then fills
 * over the third second, and snaps solid too: the missile can. A shot uses the lock up, and the
 * ring starts again. No words until it is locked: then the hit chance over it, dim, and `Q  52%`
 * in green, pulsing, once a press would fire (`Q  52%  E` once the missile would too). Its name is
 * the ship's own tag. Off screen: an arrow at the edge with HIT and the chance. Lost: a grey dashed
 * ring going out and fading.
 */
export class Reticle {
    private readonly dash: Shape;
    private readonly solid: Shape;
    private readonly snap: Shape;
    private readonly missileArc: Shape;
    private readonly lost: Shape;
    private readonly edgeArrow: Shape;
    private readonly edgeArc: Shape;
    private readonly status: Label;
    private readonly edgeText: Label;
    /** The lock we drew last frame, and when it was first drawn complete. */
    private last: { kind: string; id: number; x: number; y: number } | undefined;
    private lockedAtMs = -1;
    private lostAtMs = -1;
    private lostAt = { x: 0, y: 0 };

    constructor(parent: Container) {
        this.lost = new Shape(parent);
        this.dash = new Shape(parent);
        this.solid = new Shape(parent);
        this.snap = new Shape(parent);
        this.missileArc = new Shape(parent);
        this.edgeArrow = new Shape(parent);
        this.edgeArc = new Shape(parent);
        this.status = new Label(parent, 0.5, 0.5);
        this.edgeText = new Label(parent, 0.5, 0.5);
    }

    /**
     * `at` is the target's screen position (undefined: no lock), `armed` the laser ready and the
     * target in the cone (only then does a shot go), `missileArmed` the missile so too, `shared` the target also locking you (its red ring sits outside ours),
     * `ptr` that attacker's pointer at the edge, if it has one (ours then goes round it: one pointer, not two side by side),
     * `slot` the warning's.
     */
    draw(lock: HudLock | undefined, at: { x: number; y: number } | undefined, armed: boolean, missileArmed: boolean, shared: boolean, nowMs: number, w: number, h: number,
        ptr?: { x: number; y: number; a: number; sz: number }, slot = 0): void {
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
        this.last = { kind: lock.kind, id: lock.id, x: at.x, y: at.y };
        this.lost.hide();
        if (lock.locked && this.lockedAtMs < 0) this.lockedAtMs = nowMs;
        if (!lock.locked) this.lockedAtMs = -1;

        const bottom = isPhone(w) ? PHONE_BOTTOM : 24;
        // A target that is locking you and has a pointer at the edge (its centre near it, on screen or not)
        // is the pointer: one mark for one ship.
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

        const p = lock.progress, r = lerp(42, 28, easeOut(p)) * (lock.kind === 'ship' ? 1 : 0.72), { x, y } = at;
        const fire = lock.locked && armed;
        if (lock.locked) {
            this.dash.hide();
            this.solid.draw(r.toFixed(1), (g) => {
                ring(g, 0, 0, r, 1.5, A, 1);
                for (let i = 0; i < 4; i++) {
                    const a = (i * Math.PI) / 2 + Math.PI / 4;
                    ln(g, Math.cos(a) * (r + 2), Math.sin(a) * (r + 2), Math.cos(a) * (r + 9), Math.sin(a) * (r + 9), 1.5, A, 1);
                }
            }).position.set(x, y);
            const age = (nowMs - this.lockedAtMs) / 1000;
            this.drawMissileArc(lock.missile, r, x, y);
            if (age < SNAP_S) this.snap.draw(Math.round(age * 120), (g) => ring(g, 0, 0, r + 20 * easeOut(age / SNAP_S), 1.5, A, 1 - age / SNAP_S)).position.set(x, y);
            else this.snap.hide();
        } else {
            this.solid.hide();
            this.snap.hide();
            this.missileArc.hide();
            const n = Math.ceil(p * 12), al = 0.35 + 0.5 * p;
            const g = this.dash.draw(`${n}|${r.toFixed(1)}|${al.toFixed(2)}`, (gg) => dashRing(gg, 0, 0, r, 12, 0.3, 0, 1.5, A, al, n));
            g.position.set(x, y);
            g.rotation = (t * 1.6) % TAU;
        }
        if (!lock.locked) return this.status.hide();
        // Over the ring (its name tag is under it); under it at the top edge. Clear of the red ring of a target locking you too.
        const above = (shared ? 50 : r + (lock.missile === undefined ? 0 : 12)) + 14, ty = y - above < 20 ? y + above + 24 : y - above;
        // On a phone the FIRE button says which key: just the chance.
        const txt = fire && !isPhone(w) ? `Q  ${lock.hit}%` + (missileArmed ? '  E' : '') : `${lock.hit}%`;
        this.status.set(txt, { size: 14, fill: fire ? A : PALETTE.dim, ls: 1 }, clamp(x, 40, w - 40), ty, fire ? 0.6 + 0.4 * pulse(t, 1.5) : 0.85);
    }

    /**
     * The missile's charge round a complete lock: a gauge open at the bottom (clear of the name tag
     * under the ring), a faint track with an arc filling clockwise over the top through the third
     * second, solid once full. `m` undefined (no launcher, or a rock): none.
     */
    private drawMissileArc(m: number | undefined, r: number, x: number, y: number): void {
        if (m === undefined) return this.missileArc.hide();
        const q = Math.round(m * 48) / 48, R = r + 14, a0 = GAUGE_FROM, a1 = GAUGE_FROM + GAUGE_SPAN;
        this.missileArc.draw(`${q}|${R.toFixed(1)}`, (g) => {
            if (q >= 1) return arc(g, 0, 0, R, a0, a1, 1.5, A, 0.95);
            arc(g, 0, 0, R, a0, a1, 1, A, 0.18);
            arc(g, 0, 0, R, a0, a0 + GAUGE_SPAN * q, 1.5, A, 0.85);
        }).position.set(x, y);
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
        this.lost.draw(Math.round(u * 40), (g) => dashRing(g, 0, 0, 32 + 30 * easeOut(u), 12, 0.36, 0, 2, PALETTE.mid, 1 - u)).position.set(this.lostAt.x, this.lostAt.y);
    }

    private hideOnTarget(): void {
        this.dash.hide();
        this.solid.hide();
        this.snap.hide();
        this.missileArc.hide();
        this.status.hide();
    }

    private hideLock(): void {
        this.hideOnTarget();
        this.edgeArrow.hide();
        this.edgeArc.hide();
        this.edgeText.hide();
    }

    /** What it shows, for scripts. */
    get shown(): { status: string; hit: string } {
        const on = this.status.t.visible ? this.status.t.text : '';
        return { status: on, hit: on || (this.edgeText.t.visible ? this.edgeText.t.text : '') };
    }
}
