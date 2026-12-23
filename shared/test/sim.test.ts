import { describe, expect, it } from 'vitest';
import {
    ANGLE_UNITS, GAME_SIZE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, TURN_PER_TICK,
    angleDelta, copyShip, cosA, createShip, sinA, stepShip,
} from '../src';
import { GOLDEN_10K, scriptedReplay } from './scriptedReplay';

describe('trig table', () => {
    it('matches Math.sin to float32 precision all the way round', () => {
        let worst = 0;
        for (let a = 0; a < ANGLE_UNITS; a++) {
            const r = (a * 2 * Math.PI) / ANGLE_UNITS;
            worst = Math.max(worst, Math.abs(sinA(a) - Math.sin(r)), Math.abs(cosA(a) - Math.cos(r)));
        }
        expect(worst).toBeLessThan(1e-7);
    });

    it('is exact at the quarter turns and wraps negative angles', () => {
        expect([sinA(0), sinA(1024), sinA(2048), sinA(3072)].map((x) => x + 0)).toEqual([0, 1, 0, -1]);
        expect([cosA(0), cosA(2048)]).toEqual([1, -1]);
        expect(sinA(-1024)).toBe(-1);
        expect(angleDelta(10, 4090)).toBe(16);
        expect(angleDelta(4090, 10)).toBe(-16);
    });
});

describe('stepShip', () => {
    it('turns 3 rad/s, as in 2019', () => {
        const s = createShip(5000, 5000, 0);
        stepShip(s, INPUT_RIGHT);
        expect(s.angle).toBe(TURN_PER_TICK);
        stepShip(s, INPUT_LEFT);
        stepShip(s, INPUT_LEFT);
        expect(s.angle).toBe(ANGLE_UNITS - TURN_PER_TICK);
        expect((TURN_PER_TICK * 30 * 2 * Math.PI) / ANGLE_UNITS).toBeCloseTo(3, 1);
    });

    it('thrusts along the facing up to the 2019 top speed of thrust/drag per tick', () => {
        const s = createShip(100, 5000, 0);
        for (let i = 0; i < 300; i++) stepShip(s, INPUT_THRUST);
        expect(s.vx).toBeCloseTo(30 / 1.75, 3);
        expect(s.vy).toBe(0);
        expect(s.thrusting).toBe(true);
    });

    it('stops on the axis that hits a wall and keeps the other', () => {
        const s = createShip(GAME_SIZE - 1, 5000, 0);
        s.vx = 10;
        s.vy = 5;
        stepShip(s, 0);
        expect(s.x).toBe(GAME_SIZE);
        expect(s.vx).toBe(0);
        expect(s.vy).not.toBe(0);
        const t = createShip(5000, 1, 0);
        t.vy = -10;
        stepShip(t, 0);
        expect([t.y, t.vy]).toEqual([0, 0]);
    });

    it('keeps every value float32, so the wire is lossless', () => {
        scriptedReplay(2000, (s) => {
            for (const v of [s.x, s.y, s.vx, s.vy]) expect(Math.fround(v)).toBe(v);
            expect(Number.isInteger(s.angle) && s.angle >= 0 && s.angle < ANGLE_UNITS).toBe(true);
        });
    });

    it('copyShip copies every field', () => {
        const a = createShip(1, 2, 3);
        a.vx = 4; a.vy = 5; a.thrusting = true;
        expect(copyShip(a, createShip(0, 0))).toEqual(a);
    });
});

describe('determinism', () => {
    it('10,000 ticks of scripted inputs hash to the golden value', () => {
        let walls = 0;
        scriptedReplay(10_000, (s) => {
            if (s.x === 0 || s.y === 0 || s.x === GAME_SIZE || s.y === GAME_SIZE) walls++;
        });
        expect(walls).toBeGreaterThan(0); // the script really exercises the walls
        expect(scriptedReplay(10_000).toString(16)).toBe(GOLDEN_10K.toString(16));
    });
});
