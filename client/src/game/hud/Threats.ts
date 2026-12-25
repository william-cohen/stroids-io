import type { Container } from 'pixi.js';
import type { HudThreat } from './HudState';
import { Label, Line, Shape, TAU, arc, boxS, clamp, inward, ln, measureText, namePieces, poly, polyF, pulse, ring, xf } from './draw';
import { edgePoint, isPhone, PHONE_BOTTOM, PHONE_TOP, warnRect, warnY } from './layout';
import { PALETTE } from './palette';

const { red: RED, amber: AMBER } = PALETTE;
const colOf = (k: HudThreat): number => (k.locked ? RED : AMBER);

/** Attackers, worst first: locked before locking; of two locked the one that locked first; of two locking the one further along. */
export function rankThreats(list: readonly HudThreat[]): HudThreat[] {
    return list.slice().sort((a, b) => Number(b.locked) - Number(a.locked) || (a.locked ? a.since - b.since : b.progress - a.progress) || a.id - b.id);
}

interface Mark { ring: Shape; line: Shape; ptr: Shape; ptrArc: Shape; name: Line; seen: boolean }

/**
 * Being locked: the warning at the top centre that says who (amber while it builds, red and
 * bigger once locked, `+n` for the rest, MISSILE INBOUND for a missile), the glow round the screen
 * edge, a thin ring on your ship, a ring filling on each attacker with a short line toward you, and
 * an arrow at the screen's edge for an attacker that is off screen.
 */
export class Threats {
    private readonly glow: Shape;
    private readonly mine: Shape;
    private readonly marks = new Map<number, Mark>();
    private readonly w1: Line;
    private readonly w2: Label;
    private readonly wm: Label;
    private readonly wmBox: Shape;
    private readonly wm2: Line;
    /** What the warning says, for scripts. */
    warning = '';
    /** Where each off-screen attacker's pointer is this frame, and its size: your own lock on one sits on it. */
    readonly pointers = new Map<number, { x: number; y: number; a: number; sz: number }>();
    private slot = 0;
    private back: number | undefined;
    private inbound = false;

    constructor(private readonly world: Container, private readonly top: Container) {
        this.glow = new Shape(top);
        this.mine = new Shape(world);
        this.w1 = new Line(top, 0.5);
        this.w2 = new Label(top, 0.5, 0.5);
        this.wmBox = new Shape(top);
        this.wm = new Label(top, 0.5, 0.5);
        this.wm2 = new Line(top, 0.5);
    }

    /**
     * `toScreen` maps a world point to the screen; `me` is your ship on screen (undefined: dead,
     * which shows none of this); `slot` the warning's (`warnY`); `back` the ship you are locking, whose
     * pointer leaves room for yours.
     */
    draw(threats: readonly HudThreat[], missileInbound: boolean, me: { x: number; y: number } | undefined, toScreen: (x: number, y: number) => { x: number; y: number }, nowMs: number, w: number, h: number, slot = 0, back?: number): void {
        const t = nowMs / 1000;
        this.slot = slot;
        this.back = back;
        this.inbound = missileInbound && !!me;
        this.pointers.clear();
        for (const m of this.marks.values()) m.seen = false;
        const ts = me ? rankThreats(threats) : [];
        this.drawWarning(ts, missileInbound && !!me, w, h, t);
        if (!me || !ts.length) {
            this.glow.hide();
            this.mine.hide();
        } else {
            const k = ts[0], col = colOf(k);
            const g = this.glow.draw(`${w}|${h}|${col}`, (gg) => {
                for (let i = 0; i < 22; i++) boxS(gg, i * 2 + 1, i * 2 + 1, w - i * 4 - 2, h - i * 4 - 2, 2.2, col, Math.pow(1 - i / 22, 2.4));
            });
            g.alpha = k.locked ? 0.5 + 0.06 * pulse(t, 1) : 0.1 + 0.3 * k.progress;
            const mg = this.mine.draw(k.locked ? 'locked' : 'locking', (gg) => {
                if (k.locked) {
                    ring(gg, 0, 0, 52, 3, RED, 1);
                    inward(gg, 0, 0, 52, RED);
                } else ring(gg, 0, 0, 52, 3, AMBER, 1);
            });
            mg.position.set(me.x, me.y);
            mg.alpha = k.locked ? 1 : 0.5 + 0.5 * k.progress;
        }
        if (me) for (const k of ts) this.drawAttacker(k, toScreen(k.x, k.y), me, w, h);
        for (const [id, m] of this.marks) {
            if (m.seen) continue;
            for (const s of [m.ring, m.line, m.ptr, m.ptrArc]) s.g.destroy();
            m.name.destroy();
            this.marks.delete(id);
        }
    }

    private mark(id: number): Mark {
        let m = this.marks.get(id);
        if (!m) {
            m = { ring: new Shape(this.world), line: new Shape(this.world), ptr: new Shape(this.top), ptrArc: new Shape(this.top), name: new Line(this.top, 0.5), seen: true };
            this.marks.set(id, m);
        }
        m.seen = true;
        return m;
    }

    private drawAttacker(k: HudThreat, at: { x: number; y: number }, me: { x: number; y: number }, w: number, h: number): void {
        const m = this.mark(k.id), col = colOf(k), r = 50;
        const phone = isPhone(w);
        const e = edgePoint(w, h, at.x, at.y, 34, phone ? PHONE_BOTTOM : 34, phone ? PHONE_TOP : 34);
        if (e.inside) {
            m.ptr.hide();
            m.ptrArc.hide();
            m.name.hide();
            const p = Math.round(k.progress * 90) / 90;
            m.ring.draw(k.locked ? 'L' : `${p}`, (g) => {
                ring(g, 0, 0, r, 2, col, 0.5);
                if (k.locked) {
                    ring(g, 0, 0, r, 3.5, col, 1);
                    inward(g, 0, 0, r, col);
                } else arc(g, 0, 0, r, -Math.PI / 2, -Math.PI / 2 + TAU * Math.max(0.02, p), 4.5, col, 1);
            }).position.set(at.x, at.y);
            // One short line toward your ring, fading at both ends; none when the two are close.
            const dx = me.x - at.x, dy = me.y - at.y, d = Math.hypot(dx, dy), a0 = r + 12, len = Math.min(120, d - a0 - 78);
            if (len > 16) {
                const g = m.line.draw(`${Math.round(len)}|${col}`, (gg) => {
                    for (let i = 0; i < 12; i++) {
                        const u0 = i / 12, u1 = (i + 1) / 12;
                        ln(gg, a0 + len * u0, 0, a0 + len * u1, 0, 2, col, 0.9 * Math.sin((Math.PI * (u0 + u1)) / 2));
                    }
                });
                g.position.set(at.x, at.y);
                g.rotation = Math.atan2(dy, dx);
            } else m.line.hide();
            return;
        }
        m.ring.hide();
        m.line.hide();
        if (!phone) {
            // Clear of the corner block and the top 3.
            if (e.x < 360 && e.y > h - 200) e.y = h - 210;
            if (e.x > w - 330 && e.y < 130) e.y = 140;
        }
        const sz = k.locked ? 24 : 18;
        // Clear of the warning (there always is one while someone locks you), where it is now: a
        // pointer on it, with its name, goes just under it. MISSILE INBOUND's frame and the LOCKED BY
        // under it reach further down. One the warning has made room for (it took the lower slot) stays.
        const wb = warnRect(w, warnY(w, h, this.slot)), wBottom = wb[3] + (this.inbound ? (phone ? 14 : 20) : 0);
        if (e.x + 70 > wb[0] && e.x - 70 < wb[2] && e.y + sz + 30 > wb[1] && e.y - sz - 4 < wBottom) e.y = wBottom + sz + 6;
        this.pointers.set(k.id, { x: e.x, y: e.y, a: e.a, sz });
        // Your own lock's arc goes round this pointer: the name moves out past it.
        const room = this.back === k.id ? 10 : 0;
        const tri = xf([sz, 0, -sz * 0.7, -sz * 0.85, -sz * 0.7, sz * 0.85], 0, 0);
        const g = m.ptr.draw(k.locked ? 'L' : 'l', (gg) => (k.locked ? polyF(gg, tri, col, 1) : poly(gg, tri, true, 3, col, 1)));
        g.position.set(e.x, e.y);
        g.rotation = e.a;
        if (!k.locked) {
            const p = Math.round(k.progress * 60) / 60;
            m.ptrArc.draw(`${p}`, (gg) => arc(gg, 0, 0, sz + 8, -Math.PI / 2, -Math.PI / 2 + TAU * Math.max(0.02, p), 3, col, 1)).position.set(e.x, e.y);
        } else m.ptrArc.hide();
        const cs = Math.cos(e.a), side = Math.abs(cs) > 0.5;
        if (side) {
            // Under the arrow, flush with the screen's edge: beside it, the name would run over your
            // own ship on a phone, and over your own pointer's hit chance when you lock them back.
            // Over it instead where under it would reach a phone's buttons or the screen's bottom.
            const below = e.y + sz + 14 + room, ny = below > (phone ? h - 150 : h - 12) ? e.y - sz - 14 - room : below;
            m.name.set(namePieces(k.name, col), { size: 13, ax: cs > 0 ? 1 : 0, ls: 0.5, st: 4, maxW: w / 2 - 70 }, cs > 0 ? w - 8 : 8, ny);
        } else {
            m.name.set(namePieces(k.name, col), { size: 13, ax: side ? (cs > 0 ? 1 : 0) : 0.5, ls: 0.5, st: 4 },
                side ? e.x - cs * (sz + 12) : clamp(e.x, 70, w - 70), side ? e.y : e.y - Math.sin(e.a) * (sz + 16 + room));
        }
    }

    private drawWarning(ts: readonly HudThreat[], inbound: boolean, w: number, h: number, t: number): void {
        const ph = isPhone(w), cx = w / 2, y0 = warnY(w, h, this.slot), maxW = ph ? w - 32 : 2 * (w - 24 - 272 - w / 2);
        if (inbound) {
            this.w1.hide();
            this.w2.hide();
            // Not a lock: framed, and flashing fast, so it reads apart from a steady LOCKED BY at a glance.
            const a = 0.45 + 0.55 * (pulse(t, 3) > 0.35 ? 1 : 0);
            // Frame and all inside maxW, clear of the top 3, as the LOCKED BY it replaces: smaller on a narrow screen.
            const size0 = ph ? 22 : 38, ls0 = ph ? 1.5 : 3, pad = ph ? 24 : 40;
            const k = Math.min(1, (maxW - pad) / measureText('MISSILE INBOUND', size0, ls0));
            this.wm.set('MISSILE INBOUND', { size: Math.floor(size0 * k), fill: RED, ls: ls0 * k, st: 5 }, cx, y0, a);
            const bw = Math.round(this.wm.width + pad * k), bh = Math.round((ph ? 34 : 56) * k);
            const box = this.wmBox.draw(`${bw}|${bh}`, (g) => {
                boxS(g, -bw / 2, -bh / 2, bw, bh, ph ? 2 : 3, RED);
                boxS(g, -bw / 2 + (ph ? 4 : 6), -bh / 2 + (ph ? 4 : 6), bw - (ph ? 8 : 12), bh - (ph ? 8 : 12), 1, RED, 0.6);
            });
            box.position.set(Math.round(cx), Math.round(y0));
            box.alpha = a;
            if (ts.length) this.wm2.set([['LOCKED BY ', RED], ...namePieces(ts[0].name, RED)], { size: ph ? 13 : 18, ax: 0.5, ls: 1, st: 4, maxW }, cx, y0 + bh / 2 + (ph ? 13 : 16));
            else this.wm2.hide();
            this.warning = 'MISSILE INBOUND' + (ts.length ? ` LOCKED BY ${ts[0].name}` : '');
            return;
        }
        this.wm.hide();
        this.wmBox.hide();
        this.wm2.hide();
        if (!ts.length) {
            this.w1.hide();
            this.w2.hide();
            this.warning = '';
            return;
        }
        const k = ts[0];
        if (k.locked) this.w1.set([['LOCKED BY ', RED], ...namePieces(k.name, RED)], { size: ph ? 22 : 38, ax: 0.5, ls: ph ? 1.5 : 3, st: 5, maxW }, cx, y0);
        else this.w1.set([['LOCKING YOU: ', AMBER], ...namePieces(k.name, AMBER)], { size: ph ? 19 : 28, ax: 0.5, ls: ph ? 1 : 2, st: 5, maxW }, cx, y0);
        this.warning = (k.locked ? 'LOCKED BY ' : 'LOCKING YOU: ') + k.name;
        if (ts.length > 1) {
            const c2 = ts.slice(1).some((q) => q.locked) ? RED : AMBER;
            this.w2.set('+' + (ts.length - 1), { size: ph ? 16 : 22, fill: c2, ls: 1, st: 4 }, cx, y0 + (ph ? 26 : k.locked ? 38 : 32));
            this.warning += ' +' + (ts.length - 1);
        } else this.w2.hide();
    }
}
