import { Container } from 'pixi.js';
import { DropKind, MAX_THRUSTERS } from '@stroids/shared';
import { drawChevron, drawGlyph } from '../combat/DropIcon';
import type { HudState, HudWeapon } from './HudState';
import { Label, Shape, box, boxS, fmt, ln, pulse, sat } from './draw';
import { M, phoneButtons, safe, type ButtonRect } from './layout';
import { PALETTE as P } from './palette';

/** How long a weapon's name and key flash white when it comes ready. */
const FLASH_S = 0.25;

/**
 * One weapon you own (#98, Quiet). Desktop: one line, `Q  LASER x2  READY` once ready, else the
 * name dim, a thin line filling and the seconds left; the key boxed and pulsing while a press would
 * fire. Touch: the same words in its button (whose black and press are MobileControls'), the line
 * along the button's foot. A weapon you don't own has no line on a desktop, and an empty button.
 */
class Weapon {
    private readonly g: Shape;
    private readonly armedBox: Shape;
    private readonly key: Label;
    private readonly name: Label;
    private readonly status: Label;
    private readyAtMs = -1e9;
    private wasReady = true;

    constructor(parent: Container, private readonly letter: 'Q' | 'E', private readonly label: string) {
        this.g = new Shape(parent);
        this.armedBox = new Shape(parent);
        this.key = new Label(parent, 0, 0.5);
        this.name = new Label(parent, 0, 0.5);
        this.status = new Label(parent, 0, 0.5);
    }

    /** Seconds since it last came ready (large when it never has). */
    private since(sp: HudWeapon, nowMs: number): number {
        const ready = sp.owned && sp.left <= 0;
        if (ready && !this.wasReady) this.readyAtMs = nowMs;
        this.wasReady = ready || !sp.owned;
        return (nowMs - this.readyAtMs) / 1000;
    }

    private text(sp: HudWeapon): string {
        return this.label + (sp.shots > 1 ? ' x' + sp.shots : '');
    }

    /** Desktop: the line at (x, y), its middle. */
    drawRow(sp: HudWeapon, armed: boolean, x: number, y: number, nowMs: number): void {
        const since = this.since(sp, nowMs);
        if (!sp.owned) return this.hide();
        const A = P.mine, ready = sp.left <= 0, flash = ready && since < FLASH_S, q = Math.round((ready ? 1 : sat(1 - sp.left / sp.cooldown)) * 60) / 60;
        this.key.set(this.letter, { size: 16, fill: ready ? (flash ? P.white : A) : P.dim, ls: 1 }, x, y, ready ? 1 : 0.75);
        this.name.set(this.text(sp), { size: 15, fill: ready ? P.light : P.dim, ls: 1.5 }, x + 22, y, ready ? 1 : 0.7);
        const bx = x + 140;
        this.status.t.anchor.set(0, 0.5);
        if (ready) this.status.set('READY', { size: 14, fill: flash ? P.white : A, ls: 1.5 }, bx, y);
        else this.status.set(sp.left.toFixed(1), { size: 13, fill: P.dim, ls: 0.5 }, bx + 66, y, 0.8);
        if (ready) this.g.hide();
        else this.g.draw(`r${x}|${y}|${q}`, (g) => {
            ln(g, bx, y, bx + 58, y, 1.5, P.faint, 1);
            ln(g, bx, y, bx + 58 * q, y, 3, P.mid, 1);
        });
        if (armed && ready) this.armedBox.draw(`a${x}|${y}`, (g) => boxS(g, x - 5, y - 11, 21, 22, 1.5, A, 1)).alpha = 0.55 + 0.45 * pulse(nowMs / 1000, 1.5);
        else this.armedBox.hide();
    }

    /** Touch: inside button `b`. */
    drawButton(sp: HudWeapon, armed: boolean, b: ButtonRect, nowMs: number): void {
        const since = this.since(sp, nowMs);
        const A = P.mine, owned = sp.owned, ready = owned && sp.left <= 0, flash = ready && since < FLASH_S;
        const q = Math.round((ready ? 1 : owned ? sat(1 - sp.left / sp.cooldown) : 0) * 60) / 60;
        this.key.hide();
        this.g.draw(`b${b.x}|${b.y}|${b.w}|${owned}|${ready}|${q}|${flash}`, (g) => {
            if (flash) box(g, b.x, b.y, b.w, b.h, A, 0.3);
            boxS(g, b.x + 0.75, b.y + 0.75, b.w - 1.5, b.h - 1.5, 1.5, ready ? A : P.faint, owned ? 1 : 0.5);
            if (owned && !ready) {
                box(g, b.x + 8, b.y + b.h - 9, b.w - 16, 2, P.faint, 1);
                box(g, b.x + 8, b.y + b.h - 9, (b.w - 16) * q, 2, P.mid, 1);
            }
        });
        if (armed && ready) this.armedBox.draw(`p${b.x}|${b.y}|${b.w}`, (g) => boxS(g, b.x - 3, b.y - 3, b.w + 6, b.h + 6, 1.5, A, 1)).alpha = 0.4 + 0.6 * pulse(nowMs / 1000, 1.5);
        else this.armedBox.hide();
        this.name.set(this.text(sp), { size: 14, fill: ready ? P.light : P.dim, ls: 1 }, b.x + 12, b.y + b.h / 2 - 2, owned ? (ready ? 1 : 0.7) : 0.35);
        this.status.t.anchor.set(1, 0.5);
        this.status.set(!owned ? '' : ready ? 'READY' : sp.left.toFixed(1), { size: 13, fill: ready ? A : P.dim }, b.x + b.w - 10, b.y + b.h / 2 - 2);
    }

    hide(): void {
        this.g.hide();
        this.armedBox.hide();
        this.key.hide();
        this.name.hide();
        this.status.hide();
    }
}

/** The signs' glyphs: the drops' own, at this scale (half-size about 7 px). */
const SIGN_S = 0.78;
/** The signs' pitch, and the bar under the shield. */
const SIGN_W = 26;
const BAR_W = 16;

/**
 * What you've picked up that isn't a weapon (#100; the owner: "Can the quiet hud still show shields and
 * thruster upgrade status? Similar to signs?"), as small signs in #98's option C's style, with the
 * drops' own glyphs, so what you pick up is what you see. Only what you own is drawn.
 *   shield     the drop's shield in blue, a short bar under it: lit and the bar full while it's up;
 *              dim with the bar filling while it recharges; a white flash as it comes back
 *   thrusters  the drop's three chevrons, one lit in the soft green for each level, from the bottom
 */
class Signs {
    private readonly g: Shape;
    private backAtMs = -1e9;
    private wasUp = true;

    constructor(parent: Container) {
        this.g = new Shape(parent);
    }

    /** Draw from (x, y), the middle of the score's line; returns the width used. */
    draw(s: HudState, x: number, y: number): number {
        const up = s.bubble && s.bubbleLeft <= 0;
        if (up && !this.wasUp) this.backAtMs = s.nowMs;
        this.wasUp = up || !s.bubble;
        const flash = up && s.nowMs - this.backAtMs < FLASH_S * 1000;
        const th = Math.min(s.thrusters, MAX_THRUSTERS), sh = s.bubble;
        if (!sh && !th) {
            this.g.hide();
            return 0;
        }
        const q = up ? 1 : Math.round(sat(1 - s.bubbleLeft / s.bubbleRecharge) * 48) / 48;
        this.g.draw(`${x}|${y}|${sh}|${up}|${q}|${flash}|${th}`, (g) => {
            let cx = x + 8;
            if (sh) {
                drawGlyph(g, DropKind.Shield, cx, y - 2, SIGN_S, flash ? P.white : P.shield, up ? 1 : 0.35);
                box(g, cx - BAR_W / 2, y + 10, BAR_W, 2, P.faint, 1);
                box(g, cx - BAR_W / 2, y + 10, BAR_W * q, 2, P.shield, up ? 0.9 : 0.75);
                cx += SIGN_W;
            }
            if (th) for (let i = 0; i < 3; i++) {
                const lit = 2 - i < th; // the bottom chevron is level 1
                drawChevron(g, i, cx, y + 1, SIGN_S, lit ? P.mine : P.dim, lit ? 1 : 0.3);
            }
        });
        return (sh ? SIGN_W : 0) + (th ? SIGN_W : 0);
    }

    hide(): void {
        this.g.hide();
    }

    /** For scripts: what the signs say. */
    shown(s: HudState): { shield: '' | 'up' | 'charging'; thrusters: number } {
        return { shield: !s.bubble ? '' : s.bubbleLeft <= 0 ? 'up' : 'charging', thrusters: Math.min(s.thrusters, MAX_THRUSTERS) };
    }
}

/**
 * The corner (#98, Quiet): your score, LAG when the ping is high, the shield and thruster signs on the
 * score's line once you have either, and a weapon line for each weapon you own. Desktop: bottom left, the lines
 * growing up from the margin. Touch (a phone, upright or on its side): the score top left, the
 * weapons in their buttons. Inside a notch's safe area either way.
 */
export class Corner {
    readonly root = new Container();
    private readonly score: Label;
    private readonly lag: Label;
    private readonly laser: Weapon;
    private readonly missile: Weapon;
    private readonly signs: Signs;
    private last: HudState | undefined;

    constructor(parent: Container) {
        parent.addChild(this.root);
        this.score = new Label(this.root, 0, 0.5);
        this.lag = new Label(this.root, 0, 0.5);
        this.laser = new Weapon(this.root, 'Q', 'LASER');
        this.missile = new Weapon(this.root, 'E', 'MISSILE');
        this.signs = new Signs(this.root);
    }

    /** `fade` dims the desktop block (something you are fighting is behind it). */
    draw(s: HudState, fade = 1): void {
        const { width: w, height: h, me } = s, touch = s.touch;
        // Armed: a press would fire now. As the server rules (#84, #92): a complete lock on a target seen in
        // the cone at the last snapshot tick; the missile only at a ship.
        const armed = !!s.lock?.locked && s.lock.inCone;
        const missileArmed = armed && s.lock!.kind === 'ship';
        const x = Math.max(touch ? 14 : M, safe.left);
        let y: number;
        if (touch) {
            y = Math.max(14, safe.top) + 8;
            this.root.alpha = 1;
            if (me.alive) {
                const B = phoneButtons(w, h);
                this.laser.drawButton(s.laser, armed, B.laser, s.nowMs);
                this.missile.drawButton(s.missile, missileArmed, B.missile, s.nowMs);
            } else {
                this.laser.hide();
                this.missile.hide();
            }
        } else {
            this.root.alpha = (me.alive ? 1 : 0.5) * fade;
            const two = s.missile.owned, bottom = h - Math.max(M, safe.bottom) - 10;
            y = bottom - (two ? 24 : 0) - 30;
            this.laser.drawRow(s.laser, armed, x, bottom - (two ? 24 : 0), s.nowMs);
            this.missile.drawRow(s.missile, missileArmed, x, bottom, s.nowMs);
        }
        this.score.set(fmt(me.score), { size: 22, fill: P.light }, x, y, me.alive ? 0.92 : 0.5);
        // The signs: on a desktop in the READY column, so they read with the weapon lines; on a phone after the score, clear of the buttons.
        this.last = s;
        const after = x + this.score.width + 12, sx = touch ? after : Math.max(x + 140, after);
        const used = this.signs.draw(s, sx, y);
        this.lag.set(s.pingMs >= 120 ? `LAG ${Math.round(s.pingMs)} ms` : '', { size: 12, fill: P.white, ls: 1 }, used ? sx + used + 8 : x + this.score.width + 16, y);
    }

    /** What it shows, for scripts. */
    get shown(): { score: string; lag: string; shield: '' | 'up' | 'charging'; thrusters: number } {
        const signs = this.last ? this.signs.shown(this.last) : { shield: '' as const, thrusters: 0 };
        return { score: this.score.t.text, lag: this.lag.t.visible ? this.lag.t.text : '', ...signs };
    }
}
