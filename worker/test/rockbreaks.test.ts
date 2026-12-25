/**
 * One special rock, two breaks decided on the same tick (from #90's attack): two bolts, or a bolt and
 * a missile. `breakRock` says yes to the same break again (right for clients, which hear a break more
 * than once), so the server must leave a drop only for the break that took the rock.
 */
import { describe, expect, it } from 'vitest';
import { ASTEROID_SEED, LockKind, ShotResult, asteroidAt, createShip, isSpecial, makeField, makeNearIndex, type Point, type ShipState } from '@stroids/shared';
import { Combat } from '../src/Combat';
import { Drops } from '../src/Drops';
import { Missiles } from '../src/Missiles';

interface Q { id: number; ship: ShipState; visible: Set<Q>; lastBits: number }
const q = (id: number, x = 0, y = 0): Q => ({ id, ship: createShip(x, y), visible: new Set(), lastBits: 0 });

function setup() {
    const field = makeField(ASTEROID_SEED, 500);
    const index = makeNearIndex(field);
    const combat = new Combat<Q>(index);
    const drops = new Drops<Q>(combat, { rand: () => 0.5 });
    combat.onRockBreak = (i, landTick, everyone, out) => { drops.fromRock(field, i, landTick, everyone, out); };
    const missiles = new Missiles<Q>(index, combat);
    const p: Point = { x: 0, y: 0 };
    let rock = -1;
    for (let i = 0; i < field.count && rock < 0; i++) {
        asteroidAt(field, i, 100, p);
        if (isSpecial(i) && p.x > 2000 && p.x < 8000 && p.y > 2000 && p.y < 8000) rock = i;
    }
    return { field, combat, drops, missiles, rock };
}
const boltAt = (c: Combat<Q>, from: Q, rock: number, t: number, all: Set<Q>) =>
    c.shoot(from, { aim: { kind: LockKind.Rock, id: rock, since: 0 }, target: undefined, result: ShotResult.Rock, struck: rock }, t, all, () => {});

describe('one special rock broken twice: one drop', () => {
    it('two bolts from two ships on one tick', () => {
        const { combat, drops, rock } = setup();
        const a = q(1);
        const b = q(2);
        const all = new Set([a, b]);
        boltAt(combat, a, rock, 100, all);
        boltAt(combat, b, rock, 100, all);
        expect(drops.list).toHaveLength(1);
    });

    it('two bolts one tick apart (the second flies on, wide)', () => {
        const { combat, drops, rock } = setup();
        const a = q(1);
        const b = q(2);
        const all = new Set([a, b]);
        boltAt(combat, a, rock, 100, all);
        boltAt(combat, b, rock, 101, all);
        expect(drops.list).toHaveLength(1);
    });

    it('a bolt, and a missile reaching the rock on the tick the bolt is fired', () => {
        const { field, combat, drops, missiles, rock } = setup();
        const t0 = 100;
        const at: Point = { x: 0, y: 0 };
        asteroidAt(field, rock, t0 + 1, at);
        // Launched on t0 so that its first flight (t0 + 1) runs into the rock; its target far beyond, dead ahead.
        const r = field.radius[rock];
        const shooter = q(1, at.x - (30 + r + 6 + 7), at.y);
        const target = q(2, at.x + 3000, at.y);
        const bolter = q(3);
        const all = new Set([shooter, target, bolter]);
        missiles.launch(shooter, target, t0);
        boltAt(combat, bolter, rock, t0 + 1, all); // fired on t0 + 1, before missiles step that tick (World.step's order)
        missiles.step(all, t0 + 1, () => {});
        expect(missiles.stats.rocks).toBe(1);
        expect(drops.list).toHaveLength(1);
    });
});
