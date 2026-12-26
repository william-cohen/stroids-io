import { afterEach, describe, expect, it, vi } from 'vitest';
import Star, { fitSky } from './Star';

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
/** What a 1280×720 window has always shown: 3 sizes × 41 stars in 921 600 px². */
const LAPTOP_DENSITY = (3 * 41) / (1280 * 720);

/** The camera, which follows the ship; `zoom` is what the wheel and pinch change. */
const camera = { x: 5000, y: 5000, zoom: 1, width: 1280, height: 720 };

function makeSky(width: number, height: number): Star[] {
    Star.setMaxBounds(WORLD, WORLD);
    Object.assign(camera, { x: 5000, y: 5000, zoom: 1, width, height });
    // The camera's last place is the sky's own, so a test's first frame starts from standing still.
    Star.setView(camera.x, camera.y, width, height, 1);
    Star.setView(camera.x, camera.y, width, height, 1);
    const stars: Star[] = [];
    fitSky(stars, width, height);
    return stars;
}

/** One frame: the camera moves, then every star follows. */
function frame(stars: Star[], dx: number, dy: number): void {
    camera.x += dx;
    camera.y += dy;
    Star.setView(camera.x, camera.y, camera.width / camera.zoom, camera.height / camera.zoom, camera.zoom);
    for (const s of stars) s.update();
}

/** Where each star is drawn: as a place on the screen, 0 to 1 across and down. */
function onScreen(stars: Star[]): { u: number; v: number }[] {
    const width = camera.width / camera.zoom, height = camera.height / camera.zoom;
    const seen: { u: number; v: number }[] = [];
    const g = {
        rect(x: number, y: number): void {
            const u = (x - (camera.x - width / 2)) / width;
            const v = (y - (camera.y - height / 2)) / height;
            if (u >= 0 && u < 1 && v >= 0 && v < 1) seen.push({ u, v });
        },
    };
    for (const s of stars) s.draw(g as never);
    return seen;
}

/**
 * Cut the window into cells about 300 px square (12 stars each, so an empty one is a hole and not
 * bad luck) and count the cells with no star in them.
 */
function emptyCells(stars: Star[]): number {
    const cols = Math.max(1, Math.floor(camera.width / 300)), rows = Math.max(1, Math.floor(camera.height / 300));
    const seen = new Set<number>();
    for (const { u, v } of onScreen(stars)) seen.add(Math.floor(v * rows) * cols + Math.floor(u * cols));
    return cols * rows - seen.size;
}

/** Stars on the screen for each px of it. */
const density = (stars: Star[]): number => onScreen(stars).length / (camera.width * camera.height);

describe('the stars cover the view', () => {
    afterEach(() => vi.restoreAllMocks());

    const views: [string, number, number][] = [
        ['a laptop', 1280, 720],
        ['a full HD screen', 1920, 1080],
        ['a 1440p screen', 2560, 1440],
        ['a 4K screen', 3840, 2160],
        ['a phone', 390, 844],
    ];

    for (const [name, w, h] of views) {
        it(`leaves no part of ${name} (${w}×${h}) without stars, flying and after a jump, as thick as on a laptop`, () => {
            vi.spyOn(Math, 'random').mockImplementation(seeded(w * 31 + h));
            const stars = makeSky(w, h);
            for (let i = 0; i < 120; i++) frame(stars, 3 * Math.cos(i / 9), 2 * Math.sin(i / 7));
            expect(emptyCells(stars)).toBe(0);
            expect(density(stars) / LAPTOP_DENSITY).toBeGreaterThan(0.85);
            expect(density(stars) / LAPTOP_DENSITY).toBeLessThan(1.15);
            // A respawn moves the ship across the world in one frame.
            frame(stars, -2600, 1800);
            expect(emptyCells(stars)).toBe(0);
        });
    }

    it('follows the zoom: zoomed right out or in, the view is still full and as thick', () => {
        vi.spyOn(Math, 'random').mockImplementation(seeded(7));
        const stars = makeSky(1920, 1080);
        for (const zoom of [0.25, 0.5, 2, 1]) {
            camera.zoom = zoom;
            frame(stars, 1, 1);
            expect(emptyCells(stars)).toBe(0);
            expect(density(stars) / LAPTOP_DENSITY).toBeGreaterThan(0.85);
            expect(density(stars) / LAPTOP_DENSITY).toBeLessThan(1.15);
        }
    });

    it('follows a resize or a rotation, both ways', () => {
        vi.spyOn(Math, 'random').mockImplementation(seeded(11));
        const stars = makeSky(390, 844);
        for (const [w, h] of [[844, 390], [2560, 1440], [390, 844]]) {
            Object.assign(camera, { width: w, height: h });
            fitSky(stars, w, h);
            frame(stars, 2, 0);
            expect(emptyCells(stars)).toBe(0);
            expect(density(stars) / LAPTOP_DENSITY).toBeGreaterThan(0.85);
            expect(density(stars) / LAPTOP_DENSITY).toBeLessThan(1.15);
        }
    });

    it('drifts by how far the ship went, not by how many frames it took (60 Hz or 120 Hz)', () => {
        const run = (steps: number): { u: number; v: number }[] => {
            vi.spyOn(Math, 'random').mockImplementation(seeded(3));
            const stars = makeSky(1280, 720);
            frame(stars, 0, 0);
            for (let i = 0; i < steps; i++) frame(stars, 90 / steps, -30 / steps);
            vi.restoreAllMocks();
            return onScreen(stars);
        };
        const at60 = run(30), at120 = run(60);
        expect(at120.length).toBe(at60.length);
        at60.forEach((p, i) => {
            expect(at120[i].u).toBeCloseTo(p.u, 6);
            expect(at120[i].v).toBeCloseTo(p.v, 6);
        });
    });
});
