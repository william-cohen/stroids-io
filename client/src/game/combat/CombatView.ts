import { Graphics, Text, TextStyle, type Container } from 'pixi.js';
import { LockKind, asteroidAt, type AsteroidField, type LockView, type Point } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import { FONT, SIZE, leaderSize, leaderY } from '../font';
import { shownLock, shownThreats, type ShownThreat } from './lockState';

/** Plain shapes until the design issue (#73) settles the look. */
const LOCKING = 0xffb000;
const LOCKED = 0xff3030;
/** Reticle radius round a ship and round a rock. */
const SHIP_R = 34;
const ROCK_R = 22;
/** The warning arrows sit on a ring this far round our own ship. */
const ARROW_RING = 62;

const WARN_STYLE = new TextStyle({ fontFamily: FONT, fontSize: SIZE.leader, fill: LOCKING, align: 'center' });

/** What the view needs to know about our own ship. */
interface Own { x: number; y: number; alive: boolean }

/**
 * Combat on screen, for now the lock: a reticle on our target that fills over 2 s and turns red
 * once locked, and when someone is locking us, a mark on their ship, an arrow round ours that
 * points at them (they may be off screen on a phone), and a line of text with a countdown.
 *
 * Everything is drawn where its subject is drawn: other ships at the interp tick (their tracks'
 * poses), rocks at the predicted tick. Progress is read at the predicted tick (see shownLock).
 */
export class CombatView {
    private readonly world = new Graphics();
    private readonly warn: Text;
    private readonly p: Point = { x: 0, y: 0 };
    /** What the last frame showed, for scripts (window.__stroids). */
    shown: { lock: ReturnType<typeof shownLock>; at: Point | undefined; threats: ShownThreat[]; warning: string } = { lock: undefined, at: undefined, threats: [], warning: '' };

    constructor(camera: Container, gui: Container, canvasWidth: number) {
        camera.addChild(this.world);
        this.warn = new Text({ text: '', style: WARN_STYLE });
        this.warn.anchor.set(0.5, 0);
        // Under the leader line and the death line: the top of the screen, never its middle.
        this.warn.position.set(canvasWidth / 2, leaderY(canvasWidth) + 2 * (leaderSize(canvasWidth) + 8));
        gui.addChild(this.warn);
    }

    /** Nothing to show (between sessions). */
    clear(): void {
        this.world.clear();
        this.warn.text = '';
        this.shown = { lock: undefined, at: undefined, threats: [], warning: '' };
    }

    /**
     * Draw one frame. `lock` is ours from the latest snapshot, `threats` the ships locking us
     * (Session.threats), `tick` the predicted tick (fractional), `nowMs` for blinking.
     */
    draw(
        own: Own, lock: LockView, threats: ReadonlyMap<number, { since: number; locked: boolean }>,
        interp: Interpolator, field: AsteroidField | undefined, tick: number, nowMs: number,
    ): void {
        const g = this.world;
        g.clear();
        const shown = own.alive ? shownLock(lock, tick) : undefined;
        let at: Point | undefined;
        if (shown) {
            at = this.targetAt(shown.kind, shown.id, interp, field, tick);
            if (at) reticle(g, at.x, at.y, shown.kind === LockKind.Ship ? SHIP_R : ROCK_R, shown.progress, shown.locked, nowMs);
        }

        const list = own.alive ? shownThreats(threats, tick) : [];
        let warning = '';
        for (const t of list) {
            const track = interp.get(t.id);
            if (!track?.drawn || !track.pose.alive) continue;
            const color = t.locked ? LOCKED : LOCKING;
            const blink = t.locked && Math.floor(nowMs / 150) % 2 === 0;
            // A diamond round the ship that is locking us, and an arrow from us toward it.
            const { x, y } = track.pose;
            g.poly([x, y - 30, x + 30, y, x, y + 30, x - 30, y]).stroke({ width: 2, color, alpha: blink ? 0.4 : 1 });
            const a = Math.atan2(y - own.y, x - own.x);
            const cx = own.x + Math.cos(a) * ARROW_RING;
            const cy = own.y + Math.sin(a) * ARROW_RING;
            const s = t.locked ? 14 : 11;
            g.poly([
                cx + Math.cos(a) * s, cy + Math.sin(a) * s,
                cx + Math.cos(a + 2.5) * s, cy + Math.sin(a + 2.5) * s,
                cx + Math.cos(a - 2.5) * s, cy + Math.sin(a - 2.5) * s,
            ]).fill({ color, alpha: blink ? 0.5 : 1 });
            if (!warning) warning = t.locked ? `LOCKED ON BY ${track.name}` : `${track.name} LOCKING ON  ${t.secondsLeft.toFixed(1)}s`;
        }
        if (list.length > 1) warning += `  (+${list.length - 1})`;
        this.warn.text = warning;
        this.warn.style.fill = list[0]?.locked ? LOCKED : LOCKING;
        this.warn.alpha = list[0]?.locked && Math.floor(nowMs / 150) % 2 === 0 ? 0.5 : 1;
        this.shown = { lock: shown, at: at && { x: at.x, y: at.y }, threats: list, warning };
    }

    /** Where our target is drawn: a ship at its interp pose, a rock at the predicted tick. */
    private targetAt(kind: LockKind, id: number, interp: Interpolator, field: AsteroidField | undefined, tick: number): Point | undefined {
        if (kind === LockKind.Ship) {
            const track = interp.get(id);
            return track?.drawn && track.pose.alive ? track.pose : undefined;
        }
        if (!field || id >= field.count) return undefined;
        // A lockable rock is inside the walls, where its canonical position is the copy on screen.
        asteroidAt(field, id, tick, this.p);
        return this.p;
    }
}

/** Corner brackets round (x, y), and a ring that fills clockwise from the top as the lock grows. */
function reticle(g: Graphics, x: number, y: number, r: number, progress: number, locked: boolean, nowMs: number): void {
    const color = locked ? LOCKED : LOCKING;
    // Locked: the brackets close in a little and pulse.
    const k = locked ? r * (0.85 + 0.05 * Math.sin(nowMs / 80)) : r;
    const l = r * 0.45;
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        g.moveTo(x + sx * k, y + sy * (k - l));
        g.lineTo(x + sx * k, y + sy * k);
        g.lineTo(x + sx * (k - l), y + sy * k);
    }
    g.stroke({ width: 2, color });
    const ring = r + 8;
    g.circle(x, y, ring).stroke({ width: 1, color, alpha: 0.3 });
    if (progress > 0) {
        g.moveTo(x, y - ring);
        g.arc(x, y, ring, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * progress);
        g.stroke({ width: 3, color });
    }
}
