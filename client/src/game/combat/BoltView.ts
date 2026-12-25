import { Graphics, type Container } from 'pixi.js';
import { LockKind, ShotResult, asteroidAt, type AsteroidField, type Point, type RockBreak, type Shot } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import { PALETTE } from '../hud/palette';

/** The HUD's colours (#73): a bolt aimed at us red, every other bolt green. */
const AT_US = PALETTE.red;
const BOLT = PALETTE.green;
const TRAIL = 70;
/** A wide bolt passes this far to the side of its target, and flies on this long after. */
const WIDE_OFFSET = 70;
const WIDE_ON_MS = 250;
const SPARK_MS = 350;
const SHARDS_MS = 600;
/** A break heard of more than this many ticks after it happened (the list after Welcome) isn't shown. */
const STALE_BREAK_TICKS = 10;

/** Where the drawing is this frame: our own ship's pose and both timelines. */
export interface Scene {
    you: number;
    own: { x: number; y: number; alive: boolean };
    /** The predicted tick (our ship and the rocks), fractional. */
    tick: number;
    /** The interp tick (other ships), fractional. */
    interpTick: number;
    interp: Interpolator;
    field: AsteroidField;
}

interface Flying {
    shot: Shot;
    from: Point;
    /** On the struck thing's timeline: the tick when we heard, and whether it is ours (predicted) or another ship's (interp). */
    startTick: number;
    predicted: boolean;
    side: number;
    /** Where it was last drawn going to, for when its target is no longer drawn. */
    to: Point;
    /** Ms since it landed (wide: flying on). -1 until then. */
    landedMs: number;
}

interface Burst { x: number; y: number; ageMs: number; lifeMs: number; color: number; rock: boolean; seed: number }

/**
 * Laser bolts and what they do: the bolt flying from its shooter, and ending exactly when what it
 * strikes is drawn at the landing tick (our ship and rocks at the predicted tick, other ships at the
 * interp tick), a spark on a ship hit, a wide bolt flying past and fading, and shards where a rock
 * breaks, when the predicted tick reaches its break.
 */
export class BoltView {
    private readonly g = new Graphics();
    private readonly flying: Flying[] = [];
    private readonly bursts: Burst[] = [];
    private readonly breaks: RockBreak[] = [];
    private readonly p: Point = { x: 0, y: 0 };
    /** What has been shown, for scripts (window.__stroids). */
    readonly shown = { bolts: 0, hits: 0, wide: 0, rocks: 0, breaks: 0, late: 0 };
    /** One of our own bolts has landed, on the frame it is drawn landing (its word goes in the HUD). */
    onLanded: (shot: Shot) => void = () => {};

    constructor(camera: Container) {
        camera.addChild(this.g);
    }

    clear(): void {
        this.g.clear();
        this.flying.length = 0;
        this.bursts.length = 0;
        this.breaks.length = 0;
    }

    /** A shot heard of: its bolt starts now from where its shooter is drawn. */
    addShot(shot: Shot, scene: Scene): void {
        const from = this.shipAt(shot.shooter, scene);
        const predicted = shot.result === ShotResult.Rock
            || (shot.result === ShotResult.Ship ? shot.struck === scene.you : shot.aimKind === LockKind.Rock || shot.aimId === scene.you);
        const startTick = predicted ? scene.tick : scene.interpTick;
        const to = this.aimAt(shot, scene) ?? from;
        if (!from || !to) return; // neither end in view
        if (startTick >= shot.landTick) this.shown.late++;
        this.flying.push({ shot, from: { x: from.x, y: from.y }, startTick, predicted, side: shot.fireTick % 2 ? 1 : -1, to: { x: to.x, y: to.y }, landedMs: -1 });
        this.shown.bolts++;
    }

    /** A rock break heard of: shards when the predicted tick reaches it. */
    addBreak(b: RockBreak, scene: Scene): void {
        if (b.tick < scene.tick - STALE_BREAK_TICKS) return;
        this.breaks.push(b);
    }

    update(dtMs: number, scene: Scene): void {
        const g = this.g;
        g.clear();
        for (let i = this.breaks.length - 1; i >= 0; i--) {
            const b = this.breaks[i];
            if (scene.tick < b.tick) continue;
            this.breaks.splice(i, 1);
            asteroidAt(scene.field, b.index, b.tick, this.p);
            this.bursts.push({ x: this.p.x, y: this.p.y, ageMs: 0, lifeMs: SHARDS_MS, color: 0xd0c0a0, rock: true, seed: b.index });
            this.shown.breaks++;
        }
        for (let i = this.flying.length - 1; i >= 0; i--) {
            const f = this.flying[i];
            if (!this.drawBolt(f, dtMs, scene)) this.flying.splice(i, 1);
        }
        for (let i = this.bursts.length - 1; i >= 0; i--) {
            const b = this.bursts[i];
            b.ageMs += dtMs;
            if (b.ageMs >= b.lifeMs) {
                this.bursts.splice(i, 1);
                continue;
            }
            drawBurst(g, b);
        }
    }

    /** Draw one bolt; false once it is over. */
    private drawBolt(f: Flying, dtMs: number, scene: Scene): boolean {
        const { shot } = f;
        const tl = f.predicted ? scene.tick : scene.interpTick;
        const span = shot.landTick - f.startTick;
        const progress = span <= 0 ? 1 : Math.max(0, Math.min(1, (tl - f.startTick) / span));
        const to = this.aimAt(shot, scene);
        if (to) { f.to.x = to.x; f.to.y = to.y; }
        const color = (shot.aimKind === LockKind.Ship && shot.aimId === scene.you) || (shot.struck === scene.you && shot.result === ShotResult.Ship) ? AT_US : BOLT;
        if (progress < 1) {
            const x = f.from.x + (f.to.x - f.from.x) * progress;
            const y = f.from.y + (f.to.y - f.from.y) * progress;
            drawHead(this.g, f.from, x, y, color, 1);
            return true;
        }
        if (f.landedMs < 0) {
            f.landedMs = 0;
            if (shot.shooter === scene.you) this.onLanded(shot);
            if (shot.result === ShotResult.Ship) {
                this.bursts.push({ x: f.to.x, y: f.to.y, ageMs: 0, lifeMs: SPARK_MS, color, rock: false, seed: shot.fireTick });
                this.shown.hits++;
            } else if (shot.result === ShotResult.Rock) this.shown.rocks++;
            else this.shown.wide++;
        }
        if (shot.result !== ShotResult.Wide) return false;
        // Wide: on past the target, fading.
        f.landedMs += dtMs;
        if (f.landedMs >= WIDE_ON_MS) return false;
        const u = 1 + f.landedMs / WIDE_ON_MS / 2;
        const x = f.from.x + (f.to.x - f.from.x) * u;
        const y = f.from.y + (f.to.y - f.from.y) * u;
        drawHead(this.g, f.from, x, y, color, 1 - f.landedMs / WIDE_ON_MS);
        return true;
    }

    /** Where a ship is drawn: ours at our pose, another at its interp pose. */
    private shipAt(id: number, scene: Scene): Point | undefined {
        if (id === scene.you) return scene.own;
        const track = scene.interp.get(id);
        return track?.drawn ? track.pose : undefined;
    }

    /** Where the bolt ends now: the ship or rock it strikes, or beside what it was aimed at. */
    private aimAt(shot: Shot, scene: Scene): Point | undefined {
        if (shot.result === ShotResult.Ship) return this.shipAt(shot.struck, scene);
        if (shot.result === ShotResult.Rock) {
            asteroidAt(scene.field, shot.struck, Math.min(scene.tick, shot.landTick), this.p);
            return this.p;
        }
        let aim: Point | undefined;
        if (shot.aimKind === LockKind.Rock) {
            asteroidAt(scene.field, shot.aimId, Math.min(scene.tick, shot.landTick), this.p);
            aim = this.p;
        } else aim = this.shipAt(shot.aimId, scene);
        const from = this.shipAt(shot.shooter, scene);
        if (!aim) return undefined;
        if (!from) return aim;
        // Past it, to one side.
        const dx = aim.x - from.x;
        const dy = aim.y - from.y;
        const d = Math.hypot(dx, dy) || 1;
        const side = shot.fireTick % 2 ? 1 : -1;
        return { x: aim.x - (dy / d) * WIDE_OFFSET * side, y: aim.y + (dx / d) * WIDE_OFFSET * side };
    }
}

function drawHead(g: Graphics, from: Point, x: number, y: number, color: number, alpha: number): void {
    const dx = x - from.x;
    const dy = y - from.y;
    const d = Math.hypot(dx, dy) || 1;
    const tail = Math.min(TRAIL, d);
    g.moveTo(x - (dx / d) * tail, y - (dy / d) * tail);
    g.lineTo(x, y);
    g.stroke({ width: 3, color, alpha: 0.6 * alpha });
    g.circle(x, y, 4).fill({ color: 0xffffff, alpha });
}

function drawBurst(g: Graphics, b: Burst): void {
    const u = b.ageMs / b.lifeMs;
    const fade = 1 - u;
    if (!b.rock) {
        g.circle(b.x, b.y, 8 + 30 * u).stroke({ width: 3, color: b.color, alpha: fade });
        return;
    }
    // A rock breaking: chunks flying out.
    for (let i = 0; i < 7; i++) {
        const a = ((i + (b.seed * 0.618) % 1) / 7) * Math.PI * 2;
        const r = 6 + 50 * Math.sqrt(u);
        const x = b.x + Math.cos(a) * r;
        const y = b.y + Math.sin(a) * r;
        g.poly([x - 4, y - 3, x + 3, y - 4, x + 4, y + 3, x - 2, y + 4]).fill({ color: b.color, alpha: fade });
    }
}
