import { Container } from 'pixi.js';
import type { HudState } from './HudState';
import { Death, Notes, Tags, Top3 } from './Board';
import { Cone, type ConeMode } from './Cone';
import { Corner } from './Corner';
import { Reticle } from './Reticle';
import { Threats } from './Threats';
import { Shape } from './draw';
import { circleInRect, cornerRect, isPhone, quietRects, rockAlpha, top3Rect, warnRect, warnY, type Rect } from './layout';

/**
 * The HUD (#73, BC1 "Cone"), drawn over the game with no panels: the lock cone round your ship
 * (under the sprites), your lock on its target, the marks of anyone locking you and the warning,
 * name tags, the feedback slot, the corner block, the top 3 and the death screen.
 *
 * Fed one HudState each frame (`draw`); it reads nothing else. Every part keeps its text and
 * shapes from frame to frame and rebuilds a shape only when what it shows has changed.
 */
export class Hud {
    /** Screen-space, inside the camera under the rocks and ships: the cone. */
    private readonly under = new Container();
    /** Screen-space over everything. */
    private readonly over = new Container();
    private readonly cone: Cone;
    private readonly reticle: Reticle;
    private readonly threats: Threats;
    private readonly tags: Tags;
    private readonly notes: Notes;
    private readonly corner: Corner;
    private readonly top3: Top3;
    private readonly death: Death;
    private rects = quietRects(1, 1);
    private rectsFor = '';
    private readonly attackers = new Set<number>();
    /** The warning's slot (0 top, 1 lower while a ship is in the top one), what the rocks fade under, and the corner block's fade. */
    private slot = 0;
    private dead = false;
    private cornerFade = 1;
    private topFade = 1;

    /** `world` is the camera (the cone goes in it at index `underIndex`); `screen` a container over everything. */
    constructor(world: Container, underIndex: number, screen: Container) {
        world.addChildAt(this.under, underIndex);
        screen.addChild(this.over);
        const marks = new Container();
        const text = new Container();
        const top = new Container();
        this.over.addChild(marks, text, top);
        this.cone = new Cone(this.under);
        this.threats = new Threats(marks, top);
        this.reticle = new Reticle(marks);
        this.tags = new Tags(text);
        this.notes = new Notes(text);
        this.corner = new Corner(text);
        this.top3 = new Top3(text);
        this.death = new Death(top);
    }

    /** World to screen for the frame being drawn. */
    private screenOf(s: HudState, x: number, y: number): { x: number; y: number } {
        return { x: (x - s.view.x) * s.view.scale + s.width / 2, y: (y - s.view.y) * s.view.scale + s.height / 2 };
    }

    draw(s: HudState): void {
        const { width: w, height: h, view, me } = s;
        const toScreen = (x: number, y: number) => this.screenOf(s, x, y);
        // The cone's layer is in the camera: undo the camera so it draws in screen px.
        this.under.scale.set(1 / view.scale);
        this.under.position.set(view.x - w / 2 / view.scale, view.y - h / 2 / view.scale);

        const mine = me.alive ? toScreen(me.x, me.y) : undefined;
        this.dead = !me.alive;
        this.slot = s.threats.length || s.missileInbound ? this.warnSlot(s, toScreen) : 0;
        if (mine) {
            const mode: ConeMode = s.lock?.locked ? 'locked' : s.lock ? 'locking' : s.candidate ? 'candidate' : 'idle';
            this.cone.draw(mine.x, mine.y, me.angle, view.scale, mode, w, h, this.slot);
        } else this.cone.hide();

        this.attackers.clear();
        for (const t of s.threats) this.attackers.add(t.id);
        const lock = me.alive ? s.lock : undefined;
        const at = lock ? toScreen(lock.x, lock.y) : undefined;
        const armed = s.laser.owned && s.laser.left <= 0 && !!lock?.inCone;
        const shared = !!lock && lock.kind === 'ship' && this.attackers.has(lock.id);
        this.threats.draw(s.threats, s.missileInbound, mine, toScreen, s.nowMs, w, h, this.slot, shared ? lock!.id : undefined);
        const warn = s.threats.length || s.missileInbound ? warnRect(w, warnY(w, h, this.slot)) : undefined;
        this.reticle.draw(lock, at, armed, shared, s.nowMs, w, h, shared ? this.threats.pointers.get(lock!.id) : undefined, this.slot, warn);
        this.tags.draw(s.ships, me, lock?.kind === 'ship' ? lock.id : undefined, this.attackers, toScreen, w, h, this.threats.pointers);
        this.notes.draw(s.notes, mine, s.nowMs);
        // Your target, or a ship locking you, behind the corner block or the top 3: that text steps back to 30%.
        const behind = (box: Rect): boolean => {
            if (!mine || isPhone(w)) return false;
            if (at && lock && circleInRect(box, at.x, at.y, 44)) return true;
            return s.threats.some((t) => {
                const p = toScreen(t.x, t.y);
                return circleInRect(box, p.x, p.y, 46);
            });
        };
        this.cornerFade += ((behind(cornerRect(h)) ? 0.3 : 1) - this.cornerFade) * 0.25;
        this.topFade += ((behind(top3Rect(w)) ? 0.3 : 1) - this.topFade) * 0.25;
        this.corner.draw(s, this.cornerFade);
        this.top3.draw(s.top, w, this.topFade);
        this.death.draw(s);
    }

    /**
     * The warning's slot: the top one, unless a ship's ring is on its words and the lower one is
     * clear. It goes back up only once the top is clear by a margin, so it doesn't flicker.
     */
    private warnSlot(s: HudState, toScreen: (x: number, y: number) => { x: number; y: number }): number {
        const { width: w, height: h } = s;
        const attackers = new Set(s.threats.map((t) => t.id));
        // Its ring (50) and the name tag under it. `hard`: the ships locking you; else the others.
        const onSlot = (slot: number, margin: number, hard: boolean): boolean => {
            const box = warnRect(w, warnY(w, h, slot));
            return s.ships.some((sh) => {
                if (attackers.has(sh.id) !== hard) return false;
                const p = toScreen(sh.x, sh.y);
                return circleInRect(box, p.x, p.y, 72 + margin);
            });
        };
        const L = s.me.alive ? s.lock : undefined, at = L && toScreen(L.x, L.y);
        // Your own target's ring and words count too (a violet rock is no ship).
        const onReticle = (slot: number, margin: number): boolean => {
            if (!at) return false;
            // The ring (44 closing to 30, smaller on a rock), the name over it and the two lines under it.
            const b = warnRect(w, warnY(w, h, slot)), r = (L!.locked ? 30 : 44) * (L!.kind === 'ship' ? 1 : 0.72);
            // A target locking you too has the attacker's red ring (50) round it: its words sit outside that (Reticle).
            const shared = L!.kind === 'ship' && attackers.has(L!.id), outer = shared ? 50 : r, nameY = at.y - (shared ? 70 : r + 16);
            // A name with no room above goes under the words at a desktop's top edge, beside the ring on a phone.
            const under = !!L!.name && !isPhone(w) && nameY < 14;
            const beside = !!L!.name && isPhone(w) && nameY < 70;
            const top = L!.name && !under && !beside ? nameY - 10 : at.y - outer, bottom = at.y + outer + 22 + 34 + 10 + (under ? 26 : 0);
            return at.x + 60 + margin > b[0] && at.x - 60 - margin < b[2] && bottom + margin > b[1] && top - margin < b[3];
        };
        // What the warning must not cover (your target, a ship locking you) outranks a ship passing by:
        // with both slots taken, it goes where only a passer-by is.
        const hard = (slot: number, margin: number): boolean => onReticle(slot, margin) || onSlot(slot, margin, true);
        const busy = (slot: number, margin: number): boolean => hard(slot, margin) || onSlot(slot, margin, false);
        if (this.slot === 0) return (hard(0, 0) && !hard(1, 0)) || (busy(0, 0) && !busy(1, 0)) ? 1 : 0;
        // Back up once the top is clear by a margin, or once only a passer-by is there and the lower one is needed.
        return busy(0, 30) && !(hard(1, 0) && !hard(0, 30)) ? 1 : 0;
    }

    /** How opaque a rock at screen (x, y), radius r, should be: 40% behind the HUD's text. */
    rockAlpha(x: number, y: number, r: number, w: number, h: number): number {
        const key = `${w}|${h}|${this.slot}|${this.dead}`;
        if (key !== this.rectsFor) {
            this.rects = quietRects(w, h, this.slot, this.dead);
            this.rectsFor = key;
        }
        return rockAlpha(this.rects, x, y, r);
    }

    /** What it shows, for scripts (window.__stroids.hud()). */
    /** What the HUD says now, for scripts; `rebuilds` counts paths rebuilt since load (a still frame adds none). */
    shown(): { warning: string; lock: { status: string; hit: string }; notes: string[]; corner: { score: string; name: string; lag: string }; rebuilds: number } {
        return { warning: this.threats.warning, lock: this.reticle.shown, notes: this.notes.shown, corner: this.corner.shown, rebuilds: Shape.rebuilds };
    }
}

