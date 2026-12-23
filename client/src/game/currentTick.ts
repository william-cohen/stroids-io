import { DEV_EPOCH_MS, TICK_RATE } from '@stroids/shared';

/**
 * The world's clock: ticks since the world's epoch, as a float so drawing can sit between ticks.
 * Everything time-dependent that must agree between players (the asteroid field) asks this.
 *
 * For now it is computed from this machine's wall clock and a fixed dev epoch. Replace this one
 * function with the server clock (`ServerClock`) once it exists.
 */
export function currentTick(): number {
    return ((Date.now() - DEV_EPOCH_MS) * TICK_RATE) / 1000;
}
