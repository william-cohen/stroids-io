import type { Container } from 'pixi.js';
import type { HudThreat } from './HudState';
import { Label, Line, Shape, TAU, arc, boxS, inward, poly, polyF, pulse, ring, xf } from './draw';
import { edgePoint, isPhone, PHONE_BOTTOM, PHONE_TOP, warnRect, warnY } from './layout';
import { PALETTE } from './palette';

const RED = PALETTE.danger;

/** Attackers, worst first: locked before locking; of two locked the one that locked first; of two locking the one further along. */
export function rankThreats(list: readonly HudThreat[]): HudThreat[] {
    return list.slice().sort((a, b) => Number(b.locked) - Number(a.locked) || (a.locked ? a.since - b.since : b.progress - a.progress) || a.id - b.id);
}

interface Mark { ring: Shape; ptr: Shape; ptrArc: Shape; seen: boolean }

/**
 * Being locked (#98, Quiet), all in red, told apart by shape: one word at the top centre, LOCKING
 * (small, growing stronger) then LOCKED (bigger), `+n` for the rest, MISSILE framed and flashing for
 * a missile; the glow round the screen's edge; a ring on your ship (with inward marks once locked);
 * a ring filling on each attacker; an arrow at the edge for one off screen. Who it is is the
 * attacker's own name tag.
 */
export class Threats {
    private readonly glow: Shape;
    private readonly mine: Shape;
    private readonly marks = new Map<number, Mark>();
    private readonly w1: Line;
    private readonly w2: Label;
    private readonly wm: Label;
    private readonly wmBox: Shape;
    /** What the warning says, for scripts. */
    warning = '';
    /** Where each off-screen attacker's pointer is this frame, and its size: your own lock on one sits on it. */
    readonly pointers = new Map<number, { x: number; y: number; a: number; sz: number }>();
    private slot = 0;
    private inbound = false;

    constructor(private readonly world: Container, private readonly top: Container) {
        this.glow = new Shape(top);
        this.mine = new Shape(world);
        this.w1 = new Line(top, 0.5);
        this.w2 = new Label(top, 0.5, 0.5);
        this.wmBox = new Shape(top);
        this.wm = new Label(top, 0.5, 0.5);
    }

    /**
     * `toScreen` maps a world point to the screen; `me` is your ship on screen (undefined: dead,
     * which shows none of this); `slot` the warning's (`warnY`).
     */
    draw(threats: readonly HudThreat[], missileInbound: boolean, me: { x: number; y: number } | undefined, toScreen: (x: number, y: number) => { x: number; y: number }, nowMs: number, w: number, h: number, slot = 0): void {
        const t = nowMs / 1000;
        this.slot = slot;
        this.inbound = missileInbound && !!me;
        this.pointers.clear();
        for (const m of this.marks.values()) m.seen = false;
        const ts = me ? rankThreats(threats) : [];
        this.drawWarning(ts, missileInbound && !!me, w, h, t);
        if (!me || !ts.length) {
            this.glow.hide();
            this.mine.hide();
        } else {
            const k = ts[0];
            const g = this.glow.draw(`${w}|${h}`, (gg) => {
                for (let i = 0; i < 11; i++) boxS(gg, i * 2 + 1, i * 2 + 1, w - i * 4 - 2, h - i * 4 - 2, 2.2, RED, Math.pow(1 - i / 11, 2.4));
            });
            g.alpha = k.locked ? 0.5 + 0.06 * pulse(t, 1) : 0.1 + 0.3 * k.progress;
            const mg = this.mine.draw(k.locked ? 'locked' : 'locking', (gg) => {
                if (k.locked) {
                    ring(gg, 0, 0, 52, 3, RED, 1);
                    inward(gg, 0, 0, 52, RED);
                } else ring(gg, 0, 0, 52, 2, RED, 1);
            });
            mg.position.set(me.x, me.y);
            mg.alpha = k.locked ? 1 : 0.5 + 0.5 * k.progress;
        }
        if (me) for (const k of ts) this.drawAttacker(k, toScreen(k.x, k.y), w, h);
        for (const [id, m] of this.marks) {
            if (m.seen) continue;
            for (const s of [m.ring, m.ptr, m.ptrArc]) s.g.destroy();
            this.marks.delete(id);
        }
    }

    private mark(id: number): Mark {
        let m = this.marks.get(id);
        if (!m) {
            m = { ring: new Shape(this.world), ptr: new Shape(this.top), ptrArc: new Shape(this.top), seen: true };
            this.marks.set(id, m);
        }
        m.seen = true;
        return m;
    }

    private drawAttacker(k: HudThreat, at: { x: number; y: number }, w: number, h: number): void {
        const m = this.mark(k.id), r = 50, phone = isPhone(w);
        const e = edgePoint(w, h, at.x, at.y, 34, phone ? PHONE_BOTTOM : 34, phone ? PHONE_TOP : 34);
        if (e.inside) {
            m.ptr.hide();
            m.ptrArc.hide();
            const p = Math.round(k.progress * 90) / 90;
            m.ring.draw(k.locked ? 'L' : `${p}`, (g) => {
                ring(g, 0, 0, r, 2, RED, 0.5);
                if (k.locked) ring(g, 0, 0, r, 2.5, RED, 1);
                else arc(g, 0, 0, r, -Math.PI / 2, -Math.PI / 2 + TAU * Math.max(0.02, p), 3, RED, 1);
            }).position.set(at.x, at.y);
            return;
        }
        m.ring.hide();
        if (!phone) {
            // Clear of the corner block and the top 3.
            if (e.x < 300 && e.y > h - 130) e.y = h - 140;
            if (e.x > w - 260 && e.y < 90) e.y = 100;
        }
        const sz = k.locked ? 24 : 18;
        // Clear of the warning (there always is one while someone locks you), where it is now: a
        // pointer on it goes just under it. MISSILE's frame reaches a little lower.
        const wb = warnRect(w, warnY(w, h, this.slot)), wBottom = wb[3] + (this.inbound ? (phone ? 6 : 10) : 0);
        if (e.x + 40 > wb[0] && e.x - 40 < wb[2] && e.y + sz + 4 > wb[1] && e.y - sz - 4 < wBottom) e.y = wBottom + sz + 6;
        this.pointers.set(k.id, { x: e.x, y: e.y, a: e.a, sz });
        const tri = xf([sz, 0, -sz * 0.7, -sz * 0.85, -sz * 0.7, sz * 0.85], 0, 0);
        const g = m.ptr.draw(k.locked ? 'L' : 'l', (gg) => (k.locked ? polyF(gg, tri, RED, 1) : poly(gg, tri, true, 3, RED, 1)));
        g.position.set(e.x, e.y);
        g.rotation = e.a;
        if (!k.locked) {
            const p = Math.round(k.progress * 60) / 60;
            m.ptrArc.draw(`${p}`, (gg) => arc(gg, 0, 0, sz + 8, -Math.PI / 2, -Math.PI / 2 + TAU * Math.max(0.02, p), 3, RED, 1)).position.set(e.x, e.y);
        } else m.ptrArc.hide();
    }

    /** One word, red: MISSILE framed and flashing fast (not a lock: it reads apart at a glance), else LOCKED, or LOCKING growing stronger. */
    private drawWarning(ts: readonly HudThreat[], inbound: boolean, w: number, h: number, t: number): void {
        const ph = isPhone(w), cx = w / 2, y0 = warnY(w, h, this.slot), k = ts[0];
        this.w2.hide();
        this.warning = inbound ? 'MISSILE' : k ? (k.locked ? 'LOCKED' : 'LOCKING') : '';
        if (inbound) {
            this.w1.hide();
            const a = 0.45 + 0.55 * (pulse(t, 3) > 0.35 ? 1 : 0);
            this.wm.set('MISSILE', { size: ph ? 20 : 28, fill: RED, ls: ph ? 1.5 : 3, st: 5 }, cx, y0, a);
            const bw = Math.round(this.wm.width + (ph ? 22 : 32)), bh = ph ? 32 : 44;
            this.wmBox.draw(`${bw}|${bh}`, (g) => boxS(g, -bw / 2, -bh / 2, bw, bh, 2, RED)).position.set(Math.round(cx), Math.round(y0));
            this.wmBox.g.alpha = a;
            return;
        }
        this.wm.hide();
        this.wmBox.hide();
        if (!k) return this.w1.hide();
        this.w1.set([[k.locked ? 'LOCKED' : 'LOCKING', RED, k.locked ? 1 : 0.55 + 0.45 * k.progress]],
            { size: k.locked ? (ph ? 22 : 30) : (ph ? 16 : 20), ax: 0.5, ls: ph ? 2 : 4, st: 5 }, cx, y0);
        if (ts.length > 1) {
            this.w2.set('+' + (ts.length - 1), { size: ph ? 14 : 18, fill: RED, ls: 1, st: 4 }, cx, y0 + (ph ? 22 : 30));
            this.warning += ' +' + (ts.length - 1);
        }
    }
}
