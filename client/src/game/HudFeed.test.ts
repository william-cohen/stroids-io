import { describe, expect, it } from 'vitest';
import { INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST } from '@stroids/shared';
import { HudFeed } from './HudFeed';

const words = (f: HudFeed) => f.state.notes.map((n) => n.text);

describe('Q with nothing to shoot at', () => {
    it('says NO LOCK once per press while the laser is ready and nothing is locked in the cone', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(INPUT_FIRE_LASER | INPUT_THRUST, 16); // still held: no second word
        f.pressed(0, 32);
        f.pressed(INPUT_FIRE_LASER, 48);
        expect(words(f)).toEqual(['NO LOCK', 'NO LOCK']);
    });

    it('says nothing when the shot goes (locked in the cone), while the laser charges, or while dead', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.lock = { kind: 'ship', id: 2, x: 0, y: 0, name: 'Orion', progress: 1, locked: true, inCone: true, hit: 80 };
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(0, 16);
        f.state.lock = undefined;
        f.state.laser.left = 3;
        f.pressed(INPUT_FIRE_LASER, 32);
        f.pressed(0, 48);
        f.state.laser.left = 0;
        f.state.me.alive = false;
        f.pressed(INPUT_FIRE_LASER, 64);
        expect(words(f)).toEqual([]);
    });
});

describe('E with nothing to fire', () => {
    const lock = (kind: 'ship' | 'rock', locked: boolean) => ({ kind, id: 2, x: 0, y: 0, name: kind === 'ship' ? 'Orion' : '', progress: locked ? 1 : 0.5, locked, inCone: false, hit: 80 });

    it('says NO MISSILE once per press without the launcher', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_MISSILE, 0);
        f.pressed(INPUT_FIRE_MISSILE, 16);
        f.pressed(0, 32);
        f.state.lock = lock('ship', true);
        f.pressed(INPUT_FIRE_MISSILE, 48);
        expect(words(f)).toEqual(['NO MISSILE', 'NO MISSILE']);
    });

    it('says NO LOCK with the launcher ready and no ship locked: none, still locking, or a rock', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.missile.owned = true;
        for (const l of [undefined, lock('ship', false), lock('rock', true)]) {
            f.state.lock = l;
            f.pressed(INPUT_FIRE_MISSILE, 0);
            f.pressed(0, 16);
        }
        expect(words(f)).toEqual(['NO LOCK', 'NO LOCK', 'NO LOCK']);
    });

    it('says nothing when it fires (a ship locked, out of the cone too), while it reloads, or while dead', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.missile.owned = true;
        f.state.lock = lock('ship', true);
        f.pressed(INPUT_FIRE_MISSILE, 0);
        f.pressed(0, 16);
        f.state.lock = undefined;
        f.state.missile.left = 5;
        f.pressed(INPUT_FIRE_MISSILE, 32);
        f.pressed(0, 48);
        f.state.missile.left = 0;
        f.state.me.alive = false;
        f.pressed(INPUT_FIRE_MISSILE, 64);
        f.state.missile.owned = false;
        f.pressed(0, 80);
        f.pressed(INPUT_FIRE_MISSILE, 96);
        expect(words(f)).toEqual([]);
    });

    it('Q and E each have their own press: holding one does not hide the other', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(INPUT_FIRE_LASER | INPUT_FIRE_MISSILE, 16);
        expect(words(f)).toEqual(['NO LOCK', 'NO MISSILE']);
    });
});
