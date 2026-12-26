import { describe, expect, it } from 'vitest';
import { INPUT_FIRE_LASER, INPUT_THRUST, INPUT_LEFT } from '@stroids/shared';
import { NAME_KEY, NameStore, suggestName } from './store';
import type { KeyValueStore } from '../howto/state';
import Controls from '../game/controls/Controls';
import { Interpolator } from '../interp/Interpolator';
import { KEY, KEY_DROP, M, renameKey, top3Rect, topRect } from '../game/hud/layout';

function memory(): KeyValueStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe('NameStore', () => {
    it('has nothing on a first visit, and keeps a name for the next', () => {
        const store = memory();
        expect(new NameStore(store).get()).toBeUndefined();
        new NameStore(store).save('Vega');
        expect(store.data.get(NAME_KEY)).toBe('Vega');
        expect(new NameStore(store).get()).toBe('Vega');
    });

    it('treats a kept name the server would not accept as none', () => {
        const store = memory();
        store.data.set(NAME_KEY, '  \u200B ');
        expect(new NameStore(store).get()).toBeUndefined();
        store.data.set(NAME_KEY, '[bot] Vega');
        expect(new NameStore(store).get()).toBe('Vega');
    });

    it('works with storage that throws or is missing: nothing kept, nothing broken', () => {
        const blocked: KeyValueStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); } };
        expect(new NameStore(blocked).get()).toBeUndefined();
        expect(() => new NameStore(blocked).save('Vega')).not.toThrow();
        // `undefined` would pick localStorage as the default, which a test has none of.
        const none = new NameStore(blocked);
        expect(none.get()).toBeUndefined();
    });

    it('suggests a name of one word and three digits, which the server keeps as it is', () => {
        expect(suggestName(() => 0)).toBe('Pilot100');
        expect(suggestName(() => 0.9999)).toBe('Pilot999');
    });
});

describe('Controls while the name field is open', () => {
    class Held extends Controls {
        thrustDown(on: boolean): void { this.set('thrust', on); }
        turnLeft(on: boolean): void { this.set('left', on); }
    }

    it('lets go of every held key at once, hears none until it closes, and a key still down must be pressed again', () => {
        const c = new Held();
        c.thrustDown(true);
        c.turnLeft(true);
        c.press('fire', true);
        expect(c.bits()).toBe(INPUT_THRUST | INPUT_LEFT | INPUT_FIRE_LASER);
        c.hold(true);
        expect(c.bits()).toBe(0); // released, and the tap of fire that was still being held too
        c.thrustDown(true);
        c.press('fire', true);
        c.press('missile', true);
        expect(c.bits()).toBe(0);
        c.thrustDown(false); // a keyup is fine
        c.hold(false);
        expect(c.bits()).toBe(0); // the key that is still physically down does not come back
        c.thrustDown(true);
        expect(c.bits()).toBe(INPUT_THRUST);
    });
});

describe('Interpolator.rename', () => {
    it('renames the track and any copy of it still playing out after a re-entry', () => {
        const i = new Interpolator();
        i.enter(3, 'Bo');
        i.enter(3, 'Bo'); // left and came back: the first is retired
        i.rename(3, 'Bo Peep');
        expect([...i.values()].map((t) => t.name)).toEqual(['Bo Peep', 'Bo Peep']);
        i.rename(99, 'Nobody'); // not in view: nothing happens
        expect([...i.values()].length).toBe(2);
    });
});

describe('the rename key', () => {
    it('is in the top right corner and nothing of the top 3 or the leader runs under it, on every width', () => {
        for (const w of [320, 390, 699, 700, 844, 1280, 2560]) {
            const k = renameKey(w);
            expect(k.x + KEY).toBeLessThanOrEqual(w);
            expect(k.y).toBeGreaterThanOrEqual(0);
            if (w >= 700) {
                // The desktop's first row starts KEY_DROP lower than it did, below the key.
                const firstRow = M - 4 + KEY_DROP;
                expect(firstRow).toBeGreaterThanOrEqual(k.y + KEY);
                expect(top3Rect(w)[3]).toBeGreaterThan(firstRow + 3 * 18);
                // The key's right edge is the rows' right edge.
                expect(k.x + KEY).toBe(w - M);
            }
            expect(topRect(w)[3]).toBeGreaterThanOrEqual(k.y + KEY);
        }
    });
});
