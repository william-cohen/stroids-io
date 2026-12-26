import { describe, expect, it } from 'vitest';
import { Container } from 'pixi.js';
import { LASER_FLIGHT_TICKS, LockKind, ShotResult, asteroidAt, makeField, type Point, type Shot } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import { BoltView, type Scene } from './BoltView';

/**
 * A bolt from a shooter at `from` aimed at a ship at `target`, taken by rock 0 (#80): where its head is
 * drawn each tick, and what it tells the HUD when it lands.
 */
function fly(offset: (rock: Point) => { from: Point; target: Point }) {
    const field = makeField(7);
    const T = 300, rock = { x: 0, y: 0 };
    asteroidAt(field, 0, T + LASER_FLIGHT_TICKS, rock);
    const { from, target } = offset(rock);
    const ships = new Map([[1, from], [2, target]]);
    const interp = { get: (id: number) => (ships.has(id) ? { drawn: true, pose: ships.get(id)! } : undefined) } as unknown as Interpolator;
    // We are a bystander (id 9): the bolt is on the interp timeline, the rock on ours; both run together here.
    const scene: Scene = { you: 9, own: { x: 0, y: 0, alive: true }, tick: T, interpTick: T, interp, field, diedBefore: () => false };
    const view = new BoltView(new Container());
    const heads: Point[] = [];
    const g = (view as unknown as { g: { circle: (x: number, y: number, r: number) => unknown } }).g;
    const circle = g.circle.bind(g);
    g.circle = (x, y, r) => {
        if (r === 4) heads.push({ x, y });
        return circle(x, y, r);
    };
    let landed: { past: boolean } | undefined;
    view.onLanded = (_s, _a, past) => (landed = { past });
    const shot: Shot = { shooter: 1, aimKind: LockKind.Ship, aimId: 2, result: ShotResult.Rock, struck: 0, fireTick: T, landTick: T + LASER_FLIGHT_TICKS };
    // Our own shot, so it reports landing: we are the shooter, on the shooter's ship.
    scene.you = 1;
    scene.own = { ...from, alive: true };
    view.addShot(shot, scene);
    for (let t = T; t <= T + LASER_FLIGHT_TICKS + 1; t += 0.5) {
        scene.tick = scene.interpTick = t;
        view.update(16, scene);
    }
    const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
    return { landed, heads, rock, target, closest: Math.min(...heads.map((h) => dist(h, target))), end: heads[heads.length - 1], dist };
}

describe('a bolt a rock takes', () => {
    it('past its target reads as a miss: it goes by the target, clear of it, and on into the rock', () => {
        // The rock right behind the target, on the line of fire.
        const r = fly((rock) => ({ from: { x: rock.x - 400, y: rock.y }, target: { x: rock.x - 60, y: rock.y } }));
        expect(r.landed).toEqual({ past: true });
        // Clear of the ship's sprite (about 20 px from its centre) all the way.
        expect(r.closest).toBeGreaterThanOrEqual(30);
        expect(r.dist(r.end, r.rock)).toBeLessThan(25);
    });

    it('in front of its target is a rock in the way, flown at straight', () => {
        const r = fly((rock) => ({ from: { x: rock.x - 300, y: rock.y }, target: { x: rock.x + 200, y: rock.y } }));
        expect(r.landed).toEqual({ past: false });
        // It ends in the rock (the last head drawn is half a tick short), and no head strays to the side.
        expect(r.dist(r.end, r.rock)).toBeLessThan(25);
        for (const h of r.heads) expect(Math.abs(h.y - r.rock.y)).toBeLessThan(6);
    });
});
