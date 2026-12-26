import { Graphics, type Container } from 'pixi.js';
import { ANGLE_UNITS, MissileEnd } from '@stroids/shared';
import { PALETTE } from '../hud/palette';
import type { DrawnMissile, MissileBurst } from '../../net/Session';

/** The HUD's colours (#98): red is what can kill you, the soft green the rest. */
const INBOUND = PALETTE.danger;
const OTHER = PALETTE.mine;
/** Trail points kept per missile, one a frame. */
const TRAIL_POINTS = 20;
const BURST_MS = 450;

interface Trail { xs: number[]; ys: number[]; seen: number }
interface Burst { x: number; y: number; ageMs: number; color: number; why: MissileEnd }

/**
 * Missiles as the session places them (`Session.missiles`): a small dart with a 20-point trail,
 * red when it is after us; and a burst where one ends (`Session.takeBursts`), bigger on a ship.
 * Only the look lives here; where a missile is drawn is the session's.
 */
export class MissileView {
    private readonly g = new Graphics();
    private readonly trails = new Map<number, Trail>();
    private readonly bursts: Burst[] = [];
    private frame = 0;
    /** What has been shown, for scripts (window.__stroids). */
    readonly shown = { missiles: 0, drawn: 0, bursts: 0, ships: 0, rocks: 0 };

    constructor(camera: Container) {
        camera.addChild(this.g);
    }

    clear(): void {
        this.g.clear();
        this.trails.clear();
        this.bursts.length = 0;
    }

    burst(b: MissileBurst, you: number): void {
        const color = b.target === you ? INBOUND : OTHER;
        this.bursts.push({ x: b.x, y: b.y, ageMs: 0, color, why: b.why });
        this.trails.delete(b.id);
        this.shown.bursts++;
        if (b.why === MissileEnd.Ship) this.shown.ships++;
        else if (b.why === MissileEnd.Rock) this.shown.rocks++;
    }

    update(dtMs: number, you: number, missiles: readonly DrawnMissile[]): void {
        const g = this.g;
        g.clear();
        this.frame++;
        this.shown.drawn = missiles.length;
        for (const m of missiles) {
            let t = this.trails.get(m.id);
            if (!t) {
                t = { xs: [], ys: [], seen: 0 };
                this.trails.set(m.id, t);
                this.shown.missiles++;
            }
            t.seen = this.frame;
            t.xs.push(m.x);
            t.ys.push(m.y);
            if (t.xs.length > TRAIL_POINTS) {
                t.xs.shift();
                t.ys.shift();
            }
            const color = m.chasingUs || m.target === you ? INBOUND : OTHER;
            drawTrail(g, t, color);
            drawDart(g, m.x, m.y, (m.angle / ANGLE_UNITS) * Math.PI * 2, color);
        }
        for (const [id, t] of this.trails) if (t.seen !== this.frame) this.trails.delete(id);
        for (let i = this.bursts.length - 1; i >= 0; i--) {
            const b = this.bursts[i];
            b.ageMs += dtMs;
            if (b.ageMs >= BURST_MS) {
                this.bursts.splice(i, 1);
                continue;
            }
            drawBurst(g, b);
        }
    }
}

export function drawTrail(g: Graphics, t: Trail, color: number): void {
    const n = t.xs.length;
    for (let i = 1; i < n; i++) {
        const u = i / n;
        g.moveTo(t.xs[i - 1], t.ys[i - 1]);
        g.lineTo(t.xs[i], t.ys[i]);
        g.stroke({ width: 1 + 2 * u, color, alpha: 0.6 * u });
    }
}

/** A dart pointing along `a` (radians; forward is (cos a, sin a), as in the sim). */
export function drawDart(g: Graphics, x: number, y: number, a: number, color: number): void {
    const fx = Math.cos(a);
    const fy = Math.sin(a);
    const nose = 9;
    const back = 6;
    const wide = 4;
    g.poly([
        x + fx * nose, y + fy * nose,
        x - fx * back - fy * wide, y - fy * back + fx * wide,
        x - fx * back * 0.4, y - fy * back * 0.4,
        x - fx * back + fy * wide, y - fy * back - fx * wide,
    ]).fill({ color });
    g.circle(x - fx * back * 0.6, y - fy * back * 0.6, 2.5).fill({ color: 0xffffff, alpha: 0.8 });
}

function drawBurst(g: Graphics, b: Burst): void {
    const u = b.ageMs / BURST_MS;
    const fade = 1 - u;
    const big = b.why === MissileEnd.Ship ? 1.6 : 1;
    g.circle(b.x, b.y, (10 + 40 * Math.sqrt(u)) * big).stroke({ width: 4, color: b.color, alpha: fade });
    g.circle(b.x, b.y, (6 + 14 * u) * big).fill({ color: 0xffffff, alpha: 0.7 * fade * fade });
}
