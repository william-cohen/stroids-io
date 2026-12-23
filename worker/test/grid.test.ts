import { describe, expect, it } from 'vitest';
import { GAME_SIZE, VIEW_RADIUS } from '@stroids/shared';
import { ShipGrid } from '../src/ShipGrid';

function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface P { id: number; ship: { x: number; y: number } }

function brute(ships: P[], x: number, y: number, r: number): number[] {
    return ships.filter((s) => (s.ship.x - x) ** 2 + (s.ship.y - y) ** 2 <= r * r).map((s) => s.id).sort((a, b) => a - b);
}

describe('ShipGrid', () => {
    it('matches a brute-force scan, over random worlds, centres and radii', () => {
        const random = rng(5);
        const grid = new ShipGrid<P>();
        const out: P[] = [];
        let queries = 0;
        for (let round = 0; round < 60; round++) {
            const n = Math.floor(random() * 80);
            const ships: P[] = Array.from({ length: n }, (_, id) => ({ id, ship: { x: random() * GAME_SIZE, y: random() * GAME_SIZE } }));
            grid.build(ships);
            for (let q = 0; q < 40; q++) {
                const x = random() * GAME_SIZE;
                const y = random() * GAME_SIZE;
                const r = [VIEW_RADIUS, VIEW_RADIUS * 1.1, 50, 3000, 20000][q % 5];
                expect(grid.query(x, y, r, out).map((s) => s.id).sort((a, b) => a - b)).toEqual(brute(ships, x, y, r));
                queries++;
            }
        }
        expect(queries).toBe(2400);
    });

    it('handles the world edge: ships on the walls, queries centred off the map', () => {
        const ships: P[] = [
            { id: 0, ship: { x: 0, y: 0 } },
            { id: 1, ship: { x: GAME_SIZE, y: GAME_SIZE } },
            { id: 2, ship: { x: GAME_SIZE, y: 0 } },
            { id: 3, ship: { x: 0, y: GAME_SIZE } },
            { id: 4, ship: { x: GAME_SIZE / 2, y: GAME_SIZE / 2 } },
        ];
        const grid = new ShipGrid<P>();
        grid.build(ships);
        const out: P[] = [];
        for (const [x, y] of [[0, 0], [GAME_SIZE, GAME_SIZE], [-500, -500], [GAME_SIZE + 500, 0], [GAME_SIZE / 2, GAME_SIZE / 2], [5000, 0]]) {
            expect(grid.query(x, y, VIEW_RADIUS, out).map((s) => s.id).sort()).toEqual(brute(ships, x, y, VIEW_RADIUS));
        }
    });

    it('includes a ship exactly at the radius and excludes one just past it', () => {
        const grid = new ShipGrid<P>();
        grid.build([{ id: 1, ship: { x: 2000, y: 2000 } }, { id: 2, ship: { x: 3001, y: 2000 } }]);
        const ids = (x: number, r: number) => grid.query(x, 2000, r, []).map((s) => s.id).sort();
        expect(ids(2000, 1000)).toEqual([1]); // ship 2 is 1001 away
        expect(ids(3000, 1000)).toEqual([1, 2]); // ship 1 is exactly 1000 away: in
        expect(ids(3000, 999.5)).toEqual([2]);
    });

    it('rebuilds from scratch: ships that moved or went away are not remembered', () => {
        const grid = new ShipGrid<P>();
        const a: P = { id: 1, ship: { x: 100, y: 100 } };
        const b: P = { id: 2, ship: { x: 120, y: 100 } };
        grid.build([a, b]);
        expect(grid.query(100, 100, 50, []).length).toBe(2);
        a.ship.x = 9000;
        grid.build([a]);
        expect(grid.query(100, 100, 50, [])).toEqual([]);
        expect(grid.query(9000, 100, 50, []).map((s) => s.id)).toEqual([1]);
        grid.build([]);
        expect(grid.query(9000, 100, 50, [])).toEqual([]);
    });
});
