import { describe, expect, it } from 'vitest';
import { GAME_SIZE } from '../constants';
import { decodeDropTaken, decodeDrops, encodeDropTaken, encodeDrops } from '../wire/codec';
import {
    DROP_MARGIN, DROP_ODDS, DROP_POINTS, DropKind, PICKUP_RADIUS, ALL_KINDS, dropEffect, dropOf, heldUpgrades, inReach, insideDrop,
    isOpen, rollKind, upgradeOf, type Drop,
} from './drops';
import { EffectKind, SPARE_UPGRADE_POINTS, Upgrade, applyGains, applyUpgrade } from './effects';
import { mulberry32 } from './rng';
import {
    DRAG, DT, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, MAX_LASERS, MAX_THRUSTERS, THRUSTS, TURN_PER_TICK, createShip, resetLoadout, stepShip,
} from './ship';
import { cosA, sinA, wrapAngle } from './trig';
import { hashShip } from './hash';

describe('thrusters', () => {
    it('are +12% a level, as float32, and level 0 is the old thrust', () => {
        expect(THRUSTS[0]).toBe(30);
        expect(THRUSTS.length).toBe(MAX_THRUSTERS + 1);
        for (let l = 1; l <= MAX_THRUSTERS; l++) expect(THRUSTS[l]).toBe(Math.fround(THRUSTS[l]));
        expect(THRUSTS[1] / 30).toBeCloseTo(1.12, 6);
        expect(THRUSTS[3] / 30).toBeCloseTo(1.36, 6);
    });

    it('speed a ship up: level 3 flies a fifth to a third farther in 3 s than a bare ship', () => {
        const bare = createShip(2000, 5000, 0);
        const fast = createShip(2000, 5000, 0);
        fast.thrusters = 3;
        for (let i = 0; i < 90; i++) {
            stepShip(bare, INPUT_THRUST);
            stepShip(fast, INPUT_THRUST);
        }
        expect((fast.x - 2000) / (bare.x - 2000)).toBeGreaterThan(1.25);
        expect((fast.x - 2000) / (bare.x - 2000)).toBeLessThan(1.4);
    });

    it('at level 0 fly bit for bit as the step did before #77 (the 2019 formula, written out)', () => {
        const now = createShip(3000, 3000, 700);
        const was = createShip(3000, 3000, 700);
        const f = Math.fround;
        for (let i = 0; i < 400; i++) {
            const bits = INPUT_THRUST | (i % 50 < 10 ? INPUT_LEFT : i % 70 < 20 ? INPUT_RIGHT : 0);
            stepShip(now, bits);
            // The step as it was: THRUST itself, never a table.
            let tx = 0;
            let ty = 0;
            was.thrusting = (bits & INPUT_THRUST) !== 0;
            if (was.thrusting) {
                tx = f(30 * cosA(was.angle));
                ty = f(30 * sinA(was.angle));
            }
            if (bits & INPUT_LEFT) was.angle -= TURN_PER_TICK;
            if (bits & INPUT_RIGHT) was.angle += TURN_PER_TICK;
            was.angle = wrapAngle(was.angle);
            was.vx = f(was.vx + f(f(tx - f(was.vx * DRAG)) * DT));
            was.vy = f(was.vy + f(f(ty - f(was.vy * DRAG)) * DT));
            was.x = f(was.x + was.vx);
            was.y = f(was.y + was.vy);
            expect(hashShip(now), `tick ${i}`).toBe(hashShip(was));
        }
    });
});

describe('what a drop is', () => {
    it('has the odds the contract gives, and they add to 100', () => {
        expect(Object.fromEntries(DROP_ODDS.map(([k, w]) => [k, w]))).toEqual({
            [DropKind.Laser]: 25, [DropKind.Thrusters]: 20, [DropKind.Points]: 20, [DropKind.Shield]: 20, [DropKind.Missile]: 15,
        });
        expect(DROP_ODDS.reduce((a, [, w]) => a + w, 0)).toBe(100);
    });

    it('rolls the odds, and shares those of a kind that isn\'t out yet among the rest', () => {
        const rand = mulberry32(7);
        const count = (kinds: readonly DropKind[]) => {
            const c: Record<number, number> = {};
            for (let i = 0; i < 40_000; i++) {
                const k = rollKind(rand, kinds);
                c[k] = (c[k] ?? 0) + 1;
            }
            return c;
        };
        const all = count(ALL_KINDS);
        for (const [k, w] of DROP_ODDS) expect(all[k] / 40_000, `kind ${k}`).toBeCloseTo(w / 100, 1);
        const some = count([DropKind.Laser, DropKind.Thrusters, DropKind.Points]);
        expect(some[DropKind.Shield] ?? 0).toBe(0);
        expect(some[DropKind.Missile] ?? 0).toBe(0);
        expect(some[DropKind.Laser] / 40_000).toBeCloseTo(25 / 65, 1);
        expect(some[DropKind.Points] / 40_000).toBeCloseTo(20 / 65, 1);
    });

    it('maps each kind to an effect, and each upgrade back to its kind', () => {
        expect(dropEffect(DropKind.Laser)).toEqual({ kind: EffectKind.Upgrade, value: Upgrade.Laser });
        expect(dropEffect(DropKind.Thrusters)).toEqual({ kind: EffectKind.Upgrade, value: Upgrade.Thrusters });
        expect(dropEffect(DropKind.Shield)).toEqual({ kind: EffectKind.Upgrade, value: Upgrade.Bubble });
        expect(dropEffect(DropKind.Missile)).toEqual({ kind: EffectKind.Upgrade, value: Upgrade.Missile });
        expect(dropEffect(DropKind.Points)).toEqual({ kind: EffectKind.Points, value: DROP_POINTS });
        expect(upgradeOf(DropKind.Points)).toBe(0);
        for (const u of Object.values(Upgrade)) expect(upgradeOf(dropOf(u) as DropKind)).toBe(u);
    });

    it('lists what a ship holds one piece at a time: the lasers past the first, each thruster level, bubble, missile', () => {
        const s = createShip(0, 0);
        expect(heldUpgrades(s)).toEqual([]);
        s.lasers = 3;
        s.thrusters = 2;
        s.bubble = true;
        s.missile = true;
        expect(heldUpgrades(s)).toEqual([Upgrade.Laser, Upgrade.Laser, Upgrade.Thrusters, Upgrade.Thrusters, Upgrade.Bubble, Upgrade.Missile]);
        resetLoadout(s);
        expect(heldUpgrades(s)).toEqual([]);
    });

    it('stays inside the walls, and is open from its tick to its expiry', () => {
        expect(insideDrop(-500)).toBe(DROP_MARGIN);
        expect(insideDrop(GAME_SIZE + 500)).toBe(GAME_SIZE - DROP_MARGIN);
        expect(insideDrop(5000)).toBe(5000);
        const d: Drop = { id: 1, kind: DropKind.Laser, x: 100, y: 100, openTick: 50, expiryTick: 650 };
        expect([49, 50, 649, 650].map((t) => isOpen(d, t))).toEqual([false, true, true, false]);
        expect(inReach(d, 100 + PICKUP_RADIUS, 100)).toBe(true);
        expect(inReach(d, 100 + PICKUP_RADIUS + 0.1, 100)).toBe(false);
    });
});

describe('applyUpgrade: each kind, and what happens at its limit', () => {
    it('gives a laser up to three, then points', () => {
        const s = createShip(0, 0);
        applyUpgrade(s, Upgrade.Laser);
        expect(s.lasers).toBe(2);
        applyUpgrade(s, Upgrade.Laser);
        expect(s.lasers).toBe(MAX_LASERS);
        const score = s.score;
        applyUpgrade(s, Upgrade.Laser);
        expect(s).toMatchObject({ lasers: MAX_LASERS, score: score + SPARE_UPGRADE_POINTS });
    });

    it('gives thrusters up to three levels, then points', () => {
        const s = createShip(0, 0);
        for (let i = 1; i <= MAX_THRUSTERS; i++) {
            applyUpgrade(s, Upgrade.Thrusters);
            expect(s.thrusters).toBe(i);
        }
        applyUpgrade(s, Upgrade.Thrusters);
        expect(s).toMatchObject({ thrusters: MAX_THRUSTERS, score: SPARE_UPGRADE_POINTS });
    });

    it('gives a bubble once and a launcher once, then points', () => {
        const s = createShip(0, 0);
        applyUpgrade(s, Upgrade.Bubble);
        applyUpgrade(s, Upgrade.Missile);
        expect(s).toMatchObject({ bubble: true, missile: true, score: 0 });
        applyUpgrade(s, Upgrade.Bubble);
        applyUpgrade(s, Upgrade.Missile);
        expect(s.score).toBe(2 * SPARE_UPGRADE_POINTS);
    });

    it('is worth as many points as a Points drop, so "at its limit" and "a Points drop" are the same 100', () => {
        expect(SPARE_UPGRADE_POINTS).toBe(DROP_POINTS);
        const s = createShip(0, 0);
        applyGains(s, [dropEffect(DropKind.Points), dropEffect(DropKind.Points)]);
        expect(s.score).toBe(2 * DROP_POINTS);
    });

    it('treats an unknown upgrade as spare points, never a crash', () => {
        const s = createShip(0, 0);
        applyUpgrade(s, 99);
        expect(s.score).toBe(SPARE_UPGRADE_POINTS);
    });
});

describe('drops on the wire', () => {
    it('round trips a list, an empty one included', () => {
        const list: Drop[] = [
            { id: 1, kind: DropKind.Laser, x: 123.5, y: 9000.25, openTick: 1000, expiryTick: 1600 },
            { id: 65535, kind: DropKind.Missile, x: 40, y: 9960, openTick: 0, expiryTick: 600 },
        ];
        expect(decodeDrops(encodeDrops(list))).toEqual(list);
        expect(decodeDrops(encodeDrops([]))).toEqual([]);
        expect(decodeDropTaken(encodeDropTaken({ id: 7, ship: 3, tick: 4242 }))).toEqual({ id: 7, ship: 3, tick: 4242 });
    });

    it('rejects what is malformed: a wrong length, an unknown kind, a drop that expires before it opens', () => {
        const good = new Uint8Array(encodeDrops([{ id: 1, kind: DropKind.Laser, x: 1, y: 1, openTick: 5, expiryTick: 9 }]));
        expect(decodeDrops(good.slice(0, good.length - 1))).toBeNull();
        const bad = good.slice();
        bad[5] = 9;
        expect(decodeDrops(bad)).toBeNull();
        expect(decodeDrops(encodeDrops([{ id: 1, kind: DropKind.Laser, x: 1, y: 1, openTick: 9, expiryTick: 5 }]))).toBeNull();
        expect(decodeDropTaken(new Uint8Array(8))).toBeNull();
    });
});
