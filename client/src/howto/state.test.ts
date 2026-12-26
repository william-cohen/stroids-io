import { describe, expect, it } from 'vitest';
import { INPUT_LEFT, INPUT_THRUST } from '@stroids/shared';
import { CARD, HowtoState, SEEN_KEY, type KeyValueStore } from './state';

function memory(): KeyValueStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe('HowtoState', () => {
    it('is up on a first visit and tells its listener', () => {
        const seen: boolean[] = [];
        const state = new HowtoState(memory(), (up) => seen.push(up));
        expect(state.up).toBe(true);
        expect(seen).toEqual([true]);
    });

    it('stays up while turning, and goes away on the first thrust', () => {
        const store = memory();
        const state = new HowtoState(store, () => {});
        state.observe(INPUT_LEFT);
        expect(state.up).toBe(true);
        state.observe(INPUT_LEFT | INPUT_THRUST);
        expect(state.up).toBe(false);
        expect(store.data.get(SEEN_KEY)).toBe(CARD);
    });

    it('does not come back on a later visit', () => {
        const store = memory();
        new HowtoState(store, () => {}).dismiss();
        expect(new HowtoState(store, () => {}).up).toBe(false);
    });

    it('is up once more for a player who dismissed the card before the lock was the charge (#111)', () => {
        const store = memory();
        store.data.set(SEEN_KEY, '2');
        expect(new HowtoState(store, () => {}).up).toBe(true);
    });

    it('is up once more for a player who dismissed the card before combat, and then not again', () => {
        const store = memory();
        store.data.set(SEEN_KEY, '1');
        const state = new HowtoState(store, () => {});
        expect(state.up).toBe(true);
        state.observe(INPUT_THRUST);
        expect(new HowtoState(store, () => {}).up).toBe(false);
    });

    it('is still up on a later visit if it was never dismissed', () => {
        const store = memory();
        new HowtoState(store, () => {}); // shown, then the visitor left
        expect(new HowtoState(store, () => {}).up).toBe(true);
    });

    it('comes back on ? without forgetting it was seen', () => {
        const store = memory();
        const state = new HowtoState(store, () => {});
        state.dismiss();
        state.toggle();
        expect(state.up).toBe(true);
        expect(store.data.get(SEEN_KEY)).toBe(CARD);
        state.toggle();
        expect(state.up).toBe(false);
    });

    it('a thrust already held when it is reopened does not close it again', () => {
        const state = new HowtoState(memory(), () => {});
        state.observe(INPUT_THRUST); // dismissed by the first press
        state.open();
        state.observe(INPUT_THRUST); // still held
        expect(state.up).toBe(true);
        state.observe(0);
        state.observe(INPUT_THRUST); // a new press
        expect(state.up).toBe(false);
    });

    it('works with storage that throws (private mode)', () => {
        const broken: KeyValueStore = {
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('blocked');
            },
        };
        const state = new HowtoState(broken, () => {});
        expect(state.up).toBe(true);
        expect(() => state.dismiss()).not.toThrow();
        expect(state.up).toBe(false);
    });

    it('works with no storage at all', () => {
        const state = new HowtoState(undefined, () => {});
        expect(state.up).toBe(true);
        state.dismiss();
        expect(state.up).toBe(false);
    });
});
