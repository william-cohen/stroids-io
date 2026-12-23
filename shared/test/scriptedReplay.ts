import { createShip, stepShip, type ShipState } from '../src/sim/ship';
import { HASH_SEED, hashShip } from '../src/sim/hash';

/** Golden hash of scriptedReplay(10_000). Change it only on purpose, with a note in the PR. */
export const GOLDEN_10K = 0x08a1fcff;

/**
 * Replay `ticks` ticks of scripted inputs from a fixed start and return the hash of
 * every state along the way. Inputs come from an integer LCG and change every 17
 * ticks, with thrust held 3 times in 4 so the ship reaches top speed and hits walls.
 * Shared by the Node test and the workerd test so both run exactly this code.
 */
export function scriptedReplay(ticks: number, onStep?: (s: ShipState) => void): number {
    const s = createShip(5000, 5000, 0);
    let rng = 12345;
    let bits = 0;
    let h = HASH_SEED;
    for (let t = 0; t < ticks; t++) {
        if (t % 17 === 0) {
            rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
            bits = (rng >>> 29) & 6; // left/right bits
            if ((rng >>> 16) & 3) bits |= 1; // thrust 3 times in 4
        }
        stepShip(s, bits);
        onStep?.(s);
        h = hashShip(s, h);
    }
    return h;
}
