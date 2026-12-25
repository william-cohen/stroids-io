import { Container } from 'pixi.js';
import type { HudState, HudWeapon } from './HudState';
import { Label, Shape, box, boxS, fmt, glyph, keycap, pulse, sat, type GlyphKind } from './draw';
import { KEY, M, isPhone, phoneButtons } from './layout';
import { PALETTE as P } from './palette';

const POP_S = 0.5;

/**
 * One weapon: the key (or, on a phone, the whole button), its name, the bolts, one bar segment
 * per second of cooldown, and READY or the seconds left. Coming off cooldown it pops: the key
 * fills green for a quarter second, the last segment flashes white and an outline goes out from
 * the bar. With a lock held too, the key gets a second, pulsing outline (armed).
 */
class WeaponRow {
    private readonly key: Shape;
    private readonly bar: Shape;
    private readonly pop: Shape;
    private readonly armed: Shape;
    private readonly glyph: Shape;
    private readonly cap: Label;
    private readonly name: Label;
    private readonly shots: Label;
    private readonly status: Label;
    private readyAtMs = -1e9;
    private wasReady = true;

    constructor(parent: Container, private readonly letter: 'Q' | 'E', private readonly label: string, private readonly kind: GlyphKind) {
        this.key = new Shape(parent);
        this.bar = new Shape(parent);
        this.pop = new Shape(parent);
        this.armed = new Shape(parent);
        this.glyph = new Shape(parent);
        this.cap = new Label(parent, 0.5, 0.5);
        this.name = new Label(parent, 0, 0.5);
        this.shots = new Label(parent, 0, 0.5);
        this.status = new Label(parent, 0, 0.5);
    }

    /** Seconds since it last came ready (large when it never has). */
    private since(sp: HudWeapon, nowMs: number): number {
        const ready = sp.owned && sp.left <= 0;
        if (ready && !this.wasReady) this.readyAtMs = nowMs;
        this.wasReady = ready || !sp.owned;
        return (nowMs - this.readyAtMs) / 1000;
    }

    /** Desktop: the row at (x, y), its key box K × K. */
    drawRow(sp: HudWeapon, armed: boolean, x: number, y: number, nowMs: number): void {
        const t = nowMs / 1000, K = KEY, A = P.green, owned = sp.owned, ready = owned && sp.left <= 0, since = this.since(sp, nowMs);
        const frac = ready ? 1 : owned ? 1 - sp.left / sp.cooldown : 0, ghost = owned ? 1 : 0.45, capFill = ready && since < 0.25;
        this.glyph.hide();
        const col = ready ? A : owned ? P.text : P.faint;
        const kg = this.key.draw(`${col}|${capFill}`, (g) => keycap(g, 0, 0, K, col, capFill));
        kg.position.set(x, y);
        kg.alpha = ghost;
        this.cap.set(this.letter, { size: 17, fill: capFill ? 0x000000 : col }, x + K / 2, y + K / 2, ghost);
        if (armed && ready) {
            const g = this.armed.draw('a', (gg) => boxS(gg, -3, -3, K + 6, K + 6, 1.5, A, 1));
            g.position.set(x, y);
            g.alpha = 0.5 + 0.5 * pulse(t, 1.5);
        } else this.armed.hide();
        this.name.set(this.label, { size: 15, fill: ready ? P.text : P.dim, ls: 1.5 }, x + K + 10, y + K / 2, ghost);
        if (this.letter === 'Q') this.shots.set('x' + sp.shots, { size: 15, fill: A, ls: 0.5 }, x + K + 10 + 68, y + K / 2);
        else this.shots.hide();
        const n = Math.round(sp.cooldown), sw = 9, gap = 2, bw = n * (sw + gap) - gap, bx = x + 150, by = y + (K - 16) / 2;
        const q = Math.round(frac * n * 16) / 16, white = ready && since < 0.08;
        this.bar.draw(`${n}|${owned}|${ready}|${q}|${white}|${bx}|${by}`, (g) => {
            for (let i = 0; i < n; i++) {
                const sx = bx + i * (sw + gap);
                boxS(g, sx + 0.5, by + 0.5, sw - 1, 15, 1, P.faint, owned ? 0.9 : 0.5);
                const f = owned ? sat(q - i) : 0;
                if (f > 0) box(g, sx, by + 16 * (1 - f), sw, 16 * f, ready ? (white ? P.white : A) : P.charge, 1);
            }
        });
        this.status.t.anchor.set(0, 0.5);
        this.status.set(!owned ? '' : ready ? 'READY' : sp.left.toFixed(1) + 's', { size: 15, fill: ready ? A : P.dim, ls: 1 }, bx + bw + 10, y + K / 2);
        if (owned && ready && since < POP_S) {
            const u = since / POP_S;
            this.pop.draw(Math.round(u * 60), (g) => boxS(g, bx - 3 - 8 * u, by - 3 - 6 * u, bw + 6 + 16 * u, 22 + 12 * u, 2, A, 1 - u));
        } else this.pop.hide();
    }

    /** Phone: the whole touch button `b` (its black fill and pressed state are MobileControls'). */
    drawButton(sp: HudWeapon, armed: boolean, b: { x: number; y: number; w: number; h: number }, nowMs: number): void {
        const t = nowMs / 1000, A = P.green, owned = sp.owned, ready = owned && sp.left <= 0, since = this.since(sp, nowMs);
        const frac = ready ? 1 : owned ? 1 - sp.left / sp.cooldown : 0, ink = ready ? A : owned ? P.text : P.faint;
        this.cap.hide();
        this.shots.hide();
        const flash = ready && since < 0.2;
        const kg = this.key.draw(`${b.x}|${b.y}|${b.w}|${ready}|${owned}|${flash}`, (g) => {
            if (flash) box(g, b.x, b.y, b.w, b.h, A, 0.35);
            boxS(g, b.x + 0.75, b.y + 0.75, b.w - 1.5, b.h - 1.5, 1.5, ready ? A : owned ? P.dim : P.faint, owned ? 1 : 0.6);
        });
        kg.position.set(0, 0);
        kg.alpha = 1;
        if (armed && ready) {
            const g = this.armed.draw(`${b.x}|${b.y}|${b.w}`, (gg) => boxS(gg, b.x - 3, b.y - 3, b.w + 6, b.h + 6, 1.5, A, 1));
            g.position.set(0, 0);
            g.alpha = 0.4 + 0.6 * pulse(t, 1.5);
        } else this.armed.hide();
        this.glyph.draw(`${b.x}|${b.y}|${ink}`, (g) => glyph(g, this.kind, b.x + 24, b.y + 25, 1.15, ink, owned ? 1 : 0.6));
        this.name.set(this.label + (this.kind === 'laser' ? ' x' + sp.shots : ''), { size: 14, fill: ready ? P.text : P.dim, ls: 1 }, b.x + 46, b.y + 16, owned ? 1 : 0.6);
        this.status.t.anchor.set(1, 0.5);
        this.status.set(!owned ? '' : ready ? 'READY' : sp.left.toFixed(1) + 's', { size: 14, fill: ready ? A : P.dim }, b.x + b.w - 8, b.y + 16);
        const n = Math.round(sp.cooldown), bx = b.x + 46, bwid = b.w - 54, gap = 2, sw = (bwid - gap * (n - 1)) / n;
        const q = Math.round(frac * n * 16) / 16;
        this.bar.draw(`p|${n}|${owned}|${ready}|${q}|${b.x}|${b.y}|${b.w}`, (g) => {
            for (let i = 0; i < n; i++) {
                const f = owned ? sat(q - i) : 0;
                boxS(g, bx + i * (sw + gap) + 0.5, b.y + 33.5, sw - 1, 11, 1, P.faint, 0.9);
                if (f > 0) box(g, bx + i * (sw + gap), b.y + 33, sw * f, 12, ready ? A : P.charge, 1);
            }
        });
        if (owned && ready && since < POP_S) {
            const u = since / POP_S;
            this.pop.draw(`p${Math.round(u * 60)}`, (g) => boxS(g, b.x - 8 * u, b.y - 8 * u, b.w + 16 * u, b.h + 16 * u, 2, A, 1 - u));
        } else this.pop.hide();
    }

    hide(): void {
        for (const s of [this.key, this.bar, this.pop, this.armed, this.glyph]) s.hide();
        for (const l of [this.cap, this.name, this.shots, this.status]) l.hide();
    }
}

/**
 * The corner block: your name and score, LAG when the ping is high, the laser and missile rows
 * and the thrusters. Desktop: bottom left, rows growing up from the margin. Phone: name, score and
 * thrusters top left; the weapons are the two buttons above the movement buttons.
 */
export class Corner {
    readonly root = new Container();
    private readonly name: Label;
    private readonly score: Label;
    private readonly lag: Label;
    private readonly laser: WeaponRow;
    private readonly missile: WeaponRow;
    private readonly thr: Shape;
    private readonly thrName: Label;

    constructor(parent: Container) {
        parent.addChild(this.root);
        this.name = new Label(this.root, 0, 1);
        this.score = new Label(this.root, 0, 0);
        this.lag = new Label(this.root, 0, 1);
        this.laser = new WeaponRow(this.root, 'Q', 'LASER', 'laser');
        this.missile = new WeaponRow(this.root, 'E', 'MISSILE', 'missile');
        this.thr = new Shape(this.root);
        this.thrName = new Label(this.root, 0, 0.5);
    }

    /** `fade` dims the desktop block (something you are fighting is behind it). */
    draw(s: HudState, fade = 1): void {
        const { width: w, height: h, me } = s;
        // Armed: a press would fire now. As the server rules (#84, #92): a complete lock on a target seen in
        // the cone at the last snapshot tick; the missile only at a ship.
        const armed = !!s.lock?.locked && s.lock.inCone;
        const missileArmed = armed && s.lock!.kind === 'ship';
        const lag = s.pingMs >= 120 ? `LAG ${Math.round(s.pingMs)} ms` : '';
        if (!isPhone(w)) {
            const yT = h - M - KEY, yE = yT - 32, yQ = yE - 32;
            this.root.alpha = (me.alive ? 1 : 0.5) * fade;
            this.name.t.anchor.set(0, 1);
            this.name.set(me.name, { size: 12, fill: P.dim, ls: 1 }, M, yQ - 38);
            this.lag.t.anchor.set(0, 1);
            this.lag.set(lag, { size: 13, fill: P.white, ls: 1 }, M + 150, yQ - 38);
            this.score.set(fmt(me.score), { size: 28, fill: P.text }, M - 1, yQ - 36, 0.92);
            this.laser.drawRow(s.laser, armed, M, yQ, s.nowMs);
            this.missile.drawRow(s.missile, missileArmed, M, yE, s.nowMs);
            const th = s.thrusters;
            this.thr.draw(`d|${th}|${yT}`, (g) => {
                glyph(g, 'thrusters', M + KEY / 2, yT + KEY / 2, 0.85, th ? P.green : P.faint, th ? 1 : 0.7);
                for (let i = 0; i < 3; i++) {
                    const sx = M + 150 + i * 14;
                    boxS(g, sx + 0.5, yT + KEY / 2 - 5.5, 11, 10, 1, th > i ? P.green : P.faint, 1);
                    if (th > i) box(g, sx, yT + KEY / 2 - 6, 12, 11, P.green, 1);
                }
            });
            this.thrName.set('THRUSTERS', { size: 15, fill: th ? P.text : P.dim, ls: 1.5 }, M + KEY + 10, yT + KEY / 2, th ? 1 : 0.6);
            return;
        }
        // Phone.
        const m = 14;
        this.root.alpha = 1;
        this.name.t.anchor.set(0, 0);
        this.name.set(me.name, { size: 12, fill: P.dim, ls: 1 }, m, m - 2);
        this.score.set(fmt(me.score), { size: 26, fill: P.text }, m - 1, m + 10, me.alive ? 0.92 : 0.5);
        this.lag.t.anchor.set(1, 0);
        this.lag.set(lag, { size: 13, fill: P.white }, w - m, m + 56);
        const th = s.thrusters, y = m + 42;
        this.thrName.hide();
        this.thr.draw(`p|${th}`, (g) => {
            glyph(g, 'thrusters', m + 10, y + 10, 0.7, th ? P.green : P.faint, th ? 1 : 0.7);
            for (let i = 0; i < 3; i++) {
                const sx = m + 28 + i * 12;
                boxS(g, sx + 0.5, y + 5.5, 9, 9, 1, th > i ? P.green : P.faint, 1);
                if (th > i) box(g, sx, y + 5, 10, 10, P.green, 1);
            }
        });
        if (me.alive) {
            const B = phoneButtons(w, h);
            this.laser.drawButton(s.laser, armed, B.laser, s.nowMs);
            this.missile.drawButton(s.missile, missileArmed, B.missile, s.nowMs);
        } else {
            this.laser.hide();
            this.missile.hide();
        }
    }

    /** What it shows, for scripts. */
    get shown(): { score: string; name: string; lag: string } {
        return { score: this.score.t.text, name: this.name.t.text, lag: this.lag.t.visible ? this.lag.t.text : '' };
    }
}
