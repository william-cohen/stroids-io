import { Graphics, type Container } from 'pixi.js';
import { LockKind, ShotResult, TELEGRAPH_TICKS, asteroidAt, tookBolt, type AsteroidField, type Point, type RockBreak, type Shot } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import { PALETTE } from '../hud/palette';

/** The HUD's colours (#98): a bolt aimed at us red, every other bolt the soft green. */
const AT_US = PALETTE.danger;
const BOLT = PALETTE.mine;
const TRAIL = 70;
/** A wide bolt passes this far to the side of its target, and flies on this long after. */
const WIDE_OFFSET = 70;
const WIDE_ON_MS = 250;
/** A bolt going past its target into a rock passes at least this far from the target. */
const PAST_CLEAR = 40;
const SPARK_MS = 350;
const SHARDS_MS = 600;
/** A bolt that struck a ship is judged this many ticks after it lands (a snapshot's span), when the victim's new bubble state has reached the drawing. */
const JUDGE_TICKS = 2;
/** A break heard of more than this many ticks after it happened (the list after Welcome) isn't shown. */
const STALE_BREAK_TICKS = 10;
/** An absorbed bolt: six blue arcs pop out of the bubble over 0.5 s (#73). */
const ABSORBED_MS = 500;
const ABSORBED = PALETTE.shield;

/** Where the drawing is this frame: our own ship's pose and both timelines. */
export interface Scene {
    you: number;
    own: { x: number; y: number; alive: boolean; bubble?: boolean; bubbleReadyTick?: number };
    /** The predicted tick (our ship and the rocks), fractional. */
    tick: number;
    /** The interp tick (other ships), fractional. */
    interpTick: number;
    interp: Interpolator;
    field: AsteroidField;
    /** Whether a ship was already dead when a bolt landed on it on a tick (Session.diedBefore). */
    diedBefore: (id: number, tick: number) => boolean;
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
    /** A rock past what it was aimed at took it: drawn as a miss that goes on into the rock. */
    past: boolean;
    /** The ship it struck was dead already (an earlier bolt, a rock or a missile got it first): the bolt flies on, unseen by the HUD. */
    dead: boolean;
}

interface Burst { x: number; y: number; ageMs: number; lifeMs: number; color: number; rock: boolean; seed: number; absorbed?: boolean }

/** A bolt that has reached a ship and waits to be judged: a spark if it killed or hit bare, a flash on the bubble if one took it. */
interface Landed { shot: Shot; from: Point; at: Point; predicted: boolean; color: number }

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
    private readonly landed: Landed[] = [];
    private readonly breaks: RockBreak[] = [];
    /** Rocks our bubble stopped (#112), by index: the tick of the touch, which their shards were shown at. */
    private readonly rams = new Map<number, number>();
    private readonly p: Point = { x: 0, y: 0 };
    /** What has been shown, for scripts (window.__stroids). */
    readonly shown = { bolts: 0, hits: 0, absorbed: 0, wide: 0, rocks: 0, breaks: 0, late: 0, dead: 0, rams: 0 };
    /**
     * One of our own bolts has landed, for its word in the HUD's feedback slot: a miss or a rock on
     * the frame it is drawn landing, a bubble that took one once it has said so. A bolt that kills says
     * nothing: the kill's word comes with the points the server pays for it (HudFeed.onEffect).
     */
    onLanded: (shot: Shot, absorbed: boolean, past: boolean) => void = () => {};

    constructor(camera: Container) {
        camera.addChild(this.g);
    }

    clear(): void {
        this.g.clear();
        this.flying.length = 0;
        this.bursts.length = 0;
        this.landed.length = 0;
        this.breaks.length = 0;
        this.rams.clear();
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
        // Past the target or not is judged where the rock will be when the bolt gets there.
        const aim = shot.result === ShotResult.Rock ? this.aimedAt(shot, scene) : undefined;
        let past = false;
        if (aim) {
            const end = { x: 0, y: 0 };
            asteroidAt(scene.field, shot.struck, shot.landTick, end);
            past = along(from, aim, end) > 1;
        }
        this.flying.push({ shot, from: { x: from.x, y: from.y }, startTick, predicted, side: shot.fireTick % 2 ? 1 : -1, to: { x: to.x, y: to.y }, landedMs: -1, past, dead: false });
        this.shown.bolts++;
    }

    /** A rock break heard of: shards when the predicted tick reaches it. */
    addBreak(b: RockBreak, scene: Scene): void {
        if (b.tick < scene.tick - STALE_BREAK_TICKS || this.rammedBefore(b)) return;
        this.breaks.push(b);
    }

    /**
     * Our bubble stopped rock `index` on `tick` (#112): its shards now, where it touched us. On our screen it is
     * gone from then on, so its break (TELEGRAPH_TICKS later, or a bolt's before that) shows no shards again.
     */
    ram(index: number, tick: number, scene: Scene): void {
        this.rams.delete(index);
        this.rams.set(index, tick);
        if (this.rams.size > 32) this.rams.delete(this.rams.keys().next().value!);
        for (let i = this.breaks.length - 1; i >= 0; i--) if (this.rammedBefore(this.breaks[i])) this.breaks.splice(i, 1);
        asteroidAt(scene.field, index, tick, this.p);
        this.bursts.push({ x: this.p.x, y: this.p.y, ageMs: 0, lifeMs: SHARDS_MS, color: 0xd0c0a0, rock: true, seed: index });
        this.shown.rams++;
    }

    /** Whether break `b` is of a rock our bubble stopped, shown shattered already. */
    private rammedBefore(b: RockBreak): boolean {
        const at = this.rams.get(b.index);
        return at !== undefined && b.tick > at && b.tick <= at + TELEGRAPH_TICKS;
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
        for (let i = this.landed.length - 1; i >= 0; i--) {
            const l = this.landed[i];
            if ((l.predicted ? scene.tick : scene.interpTick) < l.shot.landTick + JUDGE_TICKS) continue;
            this.landed.splice(i, 1);
            this.judge(l, scene);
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
            // Past its target into a rock: by the target's side (clear of it), then on to the rock.
            const via = f.past ? this.besideAim(f, scene) : undefined;
            if (via) {
                const l1 = Math.hypot(via.x - f.from.x, via.y - f.from.y), l2 = Math.hypot(f.to.x - via.x, f.to.y - via.y);
                const d = progress * (l1 + l2);
                if (d <= l1) drawHead(this.g, f.from, f.from.x + (via.x - f.from.x) * (d / l1), f.from.y + (via.y - f.from.y) * (d / l1), color, 1);
                else drawHead(this.g, via, via.x + (f.to.x - via.x) * ((d - l1) / l2), via.y + (f.to.y - via.y) * ((d - l1) / l2), color, 1);
                return true;
            }
            const x = f.from.x + (f.to.x - f.from.x) * progress;
            const y = f.from.y + (f.to.y - f.from.y) * progress;
            drawHead(this.g, f.from, x, y, color, 1);
            return true;
        }
        if (f.landedMs < 0) {
            f.landedMs = 0;
            f.dead = shot.result === ShotResult.Ship && scene.diedBefore(shot.struck, shot.landTick);
            if (shot.shooter === scene.you && shot.result !== ShotResult.Ship) this.onLanded(shot, false, f.past);
            if (f.dead) this.shown.dead++;
            else if (shot.result === ShotResult.Ship) {
                // Spark or absorbed? The victim's bubble says, once its state past the landing is drawn.
                this.landed.push({ shot, from: f.from, at: { x: f.to.x, y: f.to.y }, predicted: f.predicted, color });
            } else if (shot.result === ShotResult.Rock) this.shown.rocks++;
            else this.shown.wide++;
        }
        if (shot.result !== ShotResult.Wide && !f.dead) return false;
        // Wide, or at a ship that is dead: on past where the target was, fading.
        f.landedMs += dtMs;
        if (f.landedMs >= WIDE_ON_MS) return false;
        const u = 1 + f.landedMs / WIDE_ON_MS / 2;
        const x = f.from.x + (f.to.x - f.from.x) * u;
        const y = f.from.y + (f.to.y - f.from.y) * u;
        drawHead(this.g, f.from, x, y, color, 1 - f.landedMs / WIDE_ON_MS);
        return true;
    }

    /** A bolt that struck a ship, once the ship's state past the landing is in: a bubble that took it flashes, else a spark. */
    private judge(l: Landed, scene: Scene): void {
        const { shot } = l;
        if (scene.diedBefore(shot.struck, shot.landTick)) return; // its death was heard of since the bolt landed
        const state = shot.struck === scene.you ? scene.own : scene.interp.get(shot.struck)?.pose;
        const to = this.shipAt(shot.struck, scene) ?? l.at;
        if (state && tookBolt({ bubble: !!state.bubble, bubbleReadyTick: state.bubbleReadyTick ?? 0 }, shot.landTick)) {
            // Six arcs out of the bubble, starting from the side the bolt came from.
            const ang = Math.atan2(l.from.y - to.y, l.from.x - to.x);
            this.bursts.push({ x: to.x, y: to.y, ageMs: 0, lifeMs: ABSORBED_MS, color: ABSORBED, rock: false, seed: ang, absorbed: true });
            if (shot.shooter === scene.you) this.onLanded(shot, true, false);
            this.shown.absorbed++;
        } else {
            this.bursts.push({ x: to.x, y: to.y, ageMs: 0, lifeMs: SPARK_MS, color: l.color, rock: false, seed: shot.fireTick });
            this.shown.hits++;
        }
    }

    /** Where a ship is drawn: ours at our pose, another at its interp pose. */
    private shipAt(id: number, scene: Scene): Point | undefined {
        if (id === scene.you) return scene.own;
        const track = scene.interp.get(id);
        return track?.drawn ? track.pose : undefined;
    }

    /** Where what the bolt was aimed at is drawn now (undefined: not drawn). */
    private aimedAt(shot: Shot, scene: Scene): Point | undefined {
        if (shot.aimKind === LockKind.Rock) {
            const p = { x: 0, y: 0 };
            asteroidAt(scene.field, shot.aimId, Math.min(scene.tick, shot.landTick), p);
            return p;
        }
        return this.shipAt(shot.aimId, scene);
    }

    /**
     * For a bolt going past its target into a rock: a point beside the target, on the rock's side,
     * when the straight line to the rock would pass through the target (else undefined: fly straight).
     */
    private besideAim(f: Flying, scene: Scene): Point | undefined {
        const aim = this.aimedAt(f.shot, scene);
        if (!aim) return undefined;
        const dx = f.to.x - f.from.x, dy = f.to.y - f.from.y, d = Math.hypot(dx, dy) || 1;
        // The target's side of the line to the rock, and how far it is from it.
        const off = ((aim.x - f.from.x) * -dy + (aim.y - f.from.y) * dx) / d;
        if (Math.abs(off) >= PAST_CLEAR) return undefined;
        const s = off > 0 ? -1 : off < 0 ? 1 : f.side, ax = aim.x - f.from.x, ay = aim.y - f.from.y, da = Math.hypot(ax, ay) || 1;
        return { x: aim.x - (ay / da) * PAST_CLEAR * s, y: aim.y + (ax / da) * PAST_CLEAR * s };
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

/** How far along the line from `a` through `b` the point `p` is: 0 at a, 1 at b. */
function along(a: Point, b: Point, p: Point): number {
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    return l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
}

export function drawHead(g: Graphics, from: Point, x: number, y: number, color: number, alpha: number): void {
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
    if (b.absorbed) {
        // Six arcs spreading out of the bubble, thinning as they go (b.seed is the bolt's bearing).
        const e = 1 - (1 - u) * (1 - u);
        for (let i = 0; i < 6; i++) {
            const a0 = (i / 6) * Math.PI * 2 + b.seed;
            g.arc(b.x, b.y, 32 + 30 * e, a0, a0 + 0.55).stroke({ width: 3 * fade + 0.5, color: b.color, alpha: fade });
        }
        return;
    }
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
