import { describe, expect, it } from 'vitest';
import { ANGLE_UNITS, LOCK_RANGE, angleToRadians, inArc, inLockRange } from '@stroids/shared';
import { HALF } from './Cone';
import { NOTE_LIFE_MS, addNote, emptyHud, type HudThreat } from './HudState';
import { PHONE_TOP, edgePoint, quiet, quietRects, rockAlpha } from './layout';
import { rankThreats } from './Threats';

describe('the cone is the server lock', () => {
    // A point just inside and just outside each drawn edge, at many headings, near and far.
    it('its edges are where inArc starts and stops', () => {
        const eps = 0.002;
        for (let heading = 0; heading < ANGLE_UNITS; heading += 97) {
            const ship = { x: 1000, y: -400, angle: heading }, a = angleToRadians(heading);
            for (const d of [40, 300, LOCK_RANGE - 1]) {
                for (const side of [-1, 1]) {
                    const at = (off: number) => [ship.x + d * Math.cos(a + side * off), ship.y + d * Math.sin(a + side * off)] as const;
                    expect(inArc(ship, ...at(HALF - eps))).toBe(true);
                    expect(inArc(ship, ...at(HALF + eps))).toBe(false);
                }
            }
        }
    });

    it('its far arc is LOCK_RANGE', () => {
        const ship = { x: 0, y: 0, angle: 0 };
        expect(inLockRange(ship, LOCK_RANGE - 0.5, 0)).toBe(true);
        expect(inLockRange(ship, LOCK_RANGE + 0.5, 0)).toBe(false);
    });
});

describe('rankThreats', () => {
    const t = (id: number, locked: boolean, progress: number, since: number): HudThreat => ({ id, name: `s${id}`, x: 0, y: 0, progress, locked, since });

    it('puts locked first, the earliest lock first, then the locking furthest along', () => {
        const ranked = rankThreats([t(1, false, 0.3, 5), t(2, true, 1, 40), t(3, false, 0.8, 9), t(4, true, 1, 20)]);
        expect(ranked.map((k) => k.id)).toEqual([4, 2, 3, 1]);
    });

    it('breaks ties by id and leaves its input alone', () => {
        const list = [t(9, false, 0.5, 1), t(3, false, 0.5, 1)];
        expect(rankThreats(list).map((k) => k.id)).toEqual([3, 9]);
        expect(list.map((k) => k.id)).toEqual([9, 3]);
    });
});

describe('addNote', () => {
    it('keeps the four newest and drops the ones whose time is up', () => {
        const s = emptyHud(800, 600, false, 'me');
        for (let i = 0; i < 6; i++) addNote(s, `n${i}`, 0, 100 + i);
        expect(s.notes.map((n) => n.text)).toEqual(['n2', 'n3', 'n4', 'n5']);
        addNote(s, 'late', 0, 106 + NOTE_LIFE_MS);
        expect(s.notes.map((n) => n.text)).toEqual(['late']);
    });
});

describe('edgePoint', () => {
    const W = 390, H = 844;

    it('says a point inside the insets is on screen, where it is', () => {
        expect(edgePoint(W, H, 100, 120, 34, 150, PHONE_TOP)).toEqual({ x: 100, y: 120, a: expect.any(Number), inside: true });
    });

    it('puts a pointer on the line from the centre, at the inset edge', () => {
        const right = edgePoint(W, H, W / 2 + 600, H / 2, 34);
        expect(right).toMatchObject({ x: W - 34, y: H / 2, inside: false });
        expect(right.a).toBeCloseTo(0);
        const left = edgePoint(W, H, -1000, H / 2 + 300, 34);
        expect(left.x).toBeCloseTo(34);
        expect((left.y - H / 2) / (left.x - W / 2)).toBeCloseTo(300 / (-1000 - W / 2));
    });

    it('keeps a phone pointer above you below the corner and the warning, and above the buttons below you', () => {
        expect(edgePoint(W, H, W / 2 - 40, -2000, 34, 150, PHONE_TOP).y).toBeCloseTo(PHONE_TOP);
        expect(edgePoint(W, H, W / 2 + 40, H + 2000, 34, 150, PHONE_TOP).y).toBeCloseTo(H - 150);
    });
});

describe('quiet rects', () => {
    it('fade what is under HUD text and leave open space alone', () => {
        for (const [w, h] of [[1216, 684], [390, 844]]) {
            const rects = quietRects(w, h);
            expect(quiet(rects, w / 2, h / 2)).toBe(1);
            expect(quiet(rects, 10, h - 10)).toBeCloseTo(0.12);
            expect(rockAlpha(rects, w / 2, h / 2, 25)).toBe(1);
            expect(rockAlpha(rects, 10, h - 10, 10)).toBeLessThan(0.5);
        }
    });
});
