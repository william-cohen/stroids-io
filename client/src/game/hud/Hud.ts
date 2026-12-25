import { Container } from 'pixi.js';
import type { HudState } from './HudState';
import { Death, Notes, Tags, Top3 } from './Board';
import { Cone, type ConeMode } from './Cone';
import { Corner } from './Corner';
import { Reticle } from './Reticle';
import { Threats } from './Threats';
import { Shape } from './draw';
import { quietRects, rockAlpha } from './layout';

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
        if (mine) {
            const mode: ConeMode = s.lock?.locked ? 'locked' : s.lock ? 'locking' : s.candidate ? 'candidate' : 'idle';
            this.cone.draw(mine.x, mine.y, me.angle, view.scale, mode, w, h);
        } else this.cone.hide();

        this.attackers.clear();
        for (const t of s.threats) this.attackers.add(t.id);
        const lock = me.alive ? s.lock : undefined;
        const at = lock ? toScreen(lock.x, lock.y) : undefined;
        const armed = s.laser.owned && s.laser.left <= 0 && !!lock?.inCone;
        this.reticle.draw(lock, at, armed, !!lock && lock.kind === 'ship' && this.attackers.has(lock.id), s.nowMs, w, h);
        this.threats.draw(s.threats, s.missileInbound, mine, toScreen, s.nowMs, w, h);
        this.tags.draw(s.ships, me, lock?.kind === 'ship' ? lock.id : undefined, this.attackers, toScreen, w, h);
        this.notes.draw(s.notes, mine, s.nowMs);
        this.corner.draw(s);
        this.top3.draw(s.top, w);
        this.death.draw(s);
    }

    /** How opaque a rock at screen (x, y), radius r, should be: 40% behind the HUD's text. */
    rockAlpha(x: number, y: number, r: number, w: number, h: number): number {
        const key = `${w}|${h}`;
        if (key !== this.rectsFor) {
            this.rects = quietRects(w, h);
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

