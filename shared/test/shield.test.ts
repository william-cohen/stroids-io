import { describe, expect, it } from 'vitest';
import { shieldSim } from './shieldSim';

describe('spawn shield, bots (see shieldSim.ts)', () => {
    it('nobody dies before their first input or within 1 s after it, however long they wait', () => {
        // On the old rule (3 s cap, ends at the first input) 10,000 of these bots had 1,329
        // deaths before the first input and 466 within 1 s after it.
        const r = shieldSim(3000, 7);
        expect(r.idleOver3s).toBeGreaterThan(2000); // most bots wait past the old cap
        expect(r.beforeFirstInput).toBe(0);
        expect(r.withinOneSecond).toBe(0);
        expect(r.later).toBeGreaterThan(0); // and the rocks are still deadly once it is over
    });
});
