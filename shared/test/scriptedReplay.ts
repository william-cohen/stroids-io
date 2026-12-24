import { createShip, stepShip, type ShipState } from '../src/sim/ship';
import { HASH_SEED, hashShip } from '../src/sim/hash';
import { ASTEROID_SEED } from '../src/constants';
import { makeField, makeNearIndex } from '../src/sim/asteroids';
import { LifeEvent, spawnShip, stepPlayer } from '../src/sim/collide';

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

/** Golden hash of lifeReplay(10_000). Change it only on purpose, with a note in the PR. */
export const GOLDEN_LIFE_10K = 0x9d97db5d;

/**
 * The same scripted inputs, flown by `stepPlayer` through the asteroid field of
 * ASTEROID_SEED: deaths, respawns and score as well as physics. Returns the hash of every
 * state, life fields included, and counts deaths into `out`.
 */
export function lifeReplay(ticks: number, out: { deaths: number; respawns: number } = { deaths: 0, respawns: 0 }): number {
    const index = makeNearIndex(makeField(ASTEROID_SEED));
    const s = createShip(0, 0, 0);
    spawnShip(s, index, 1, 0);
    let rng = 12345;
    let bits = 0;
    let h = HASH_SEED;
    for (let t = 1; t <= ticks; t++) {
        if (t % 17 === 0) {
            rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
            bits = (rng >>> 29) & 6;
            if ((rng >>> 16) & 3) bits |= 1;
        }
        const e = stepPlayer(s, bits, t, index, 1);
        if (e === LifeEvent.Died) out.deaths++;
        if (e === LifeEvent.Respawned) out.respawns++;
        h = hashShip(s, h);
        h = Math.imul(h ^ ((s.alive ? 1 : 0) | (s.grace ? 2 : 0) | (s.shielded ? 4 : 0)), 0x01000193) >>> 0;
        h = Math.imul(h ^ s.respawnTick, 0x01000193) >>> 0;
        h = Math.imul(h ^ s.score, 0x01000193) >>> 0;
        h = Math.imul(h ^ s.shieldLinger, 0x01000193) >>> 0;
    }
    return h;
}
