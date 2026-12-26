import { afterEach, describe, expect, it, vi } from 'vitest';
import Star from './Star';

/** A seeded stand-in for Math.random, so a failure is the same failure next time. */
function seeded(seed: number): () => number {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const WORLD = 10000;
const DENSITY = 0.000045;
const CELLS = 4;

/** The ship, standing in for `Player`: where it is, and how far it moved last frame. */
const ship = { x: 5000, y: 5000, vx: 0, vy: 0 };
const player = { getX: () => ship.x, getY: () => ship.y, getVX: () => ship.vx, getVY: () => ship.vy };

function makeSky(width: number, height: number): Star[] {
    Star.setMaxBounds(WORLD, WORLD);
    Star.setScreenBounds(1000, 1000);
    const stars: Star[] = [];
    const n = Math.round(width * height * DENSITY);
    for (let i = 0; i < n; i++) stars.push(new Star(3, player as never), new Star(2, player as never), new Star(1, player as never));
    return stars;
}

/** One frame: the ship moves, then every star follows. */
function frame(stars: Star[], dx: number, dy: number): void {
    ship.x += dx;
    ship.y += dy;
    ship.vx = dx;
    ship.vy = dy;
    for (const s of stars) s.update();
}

/** How many of CELLS × CELLS equal parts of the view, centred on the ship, have no star in them. */
function emptyCells(stars: Star[], width: number, height: number): number {
    const seen = new Set<number>();
    const g = {
        rect(x: number, y: number): void {
            const u = (x - (ship.x - width / 2)) / width;
            const v = (y - (ship.y - height / 2)) / height;
            if (u >= 0 && u < 1 && v >= 0 && v < 1) seen.add(Math.floor(v * CELLS) * CELLS + Math.floor(u * CELLS));
        },
    };
    for (const s of stars) s.draw(g as never);
    return CELLS * CELLS - seen.size;
}

describe('the stars cover the view', () => {
    afterEach(() => vi.restoreAllMocks());

    const views: [string, number, number][] = [
        ['a laptop', 1280, 720],
        ['a full HD screen', 1920, 1080],
        ['a 1440p screen', 2560, 1440],
        ['a phone', 390, 844],
    ];

    for (const [name, w, h] of views) {
        it(`leaves no part of ${name} (${w}×${h}) without stars, flying and after a jump`, () => {
            vi.spyOn(Math, 'random').mockImplementation(seeded(w * 31 + h));
            ship.x = 5000;
            ship.y = 5000;
            const stars = makeSky(w, h);
            for (let i = 0; i < 120; i++) frame(stars, 3 * Math.cos(i / 9), 2 * Math.sin(i / 7));
            expect(emptyCells(stars, w, h)).toBe(0);
            // A respawn moves the ship across the world in one frame.
            frame(stars, -2600, 1800);
            expect(emptyCells(stars, w, h)).toBe(0);
        });
    }
});
