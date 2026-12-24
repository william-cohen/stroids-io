import {
    ASTEROID_SEED, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, LifeEvent, TICK_RATE,
    createShip, makeField, makeNearIndex, mulberry32, spawnShip, stepPlayer,
} from '../src';

/** What the bots did, by when a death came relative to the bot's first input. */
export interface ShieldSimResult {
    bots: number;
    /** Died while still idle (before its first input). */
    beforeFirstInput: number;
    /** Died on or within 1 s after its first input. */
    withinOneSecond: number;
    /** Died later, while flying. */
    later: number;
    /** Bots idle for longer than 3 s (the old shield's cap) before their first input. */
    idleOver3s: number;
}

/**
 * Bots that spawn at a random tick, sit idle for a random 0 to 20 s, then fly (thrust first,
 * then a random walk of keys) for `flySeconds`. Each bot is its own life in the real field,
 * stepped by the real `stepPlayer`, so this measures the rule and nothing else.
 */
export function shieldSim(bots: number, seed = 1, flySeconds = 8): ShieldSimResult {
    const rand = mulberry32(seed);
    const index = makeNearIndex(makeField(ASTEROID_SEED));
    const r: ShieldSimResult = { bots, beforeFirstInput: 0, withinOneSecond: 0, later: 0, idleOver3s: 0 };
    const s = createShip(0, 0);
    for (let b = 0; b < bots; b++) {
        const spawnTick = 1 + Math.floor(rand() * 100_000);
        const idle = Math.floor(rand() * 20 * TICK_RATE);
        const first = spawnTick + 1 + idle;
        if (idle > 3 * TICK_RATE) r.idleOver3s++;
        spawnShip(s, index, b + 1, spawnTick);
        let bits = 0;
        for (let t = spawnTick + 1; t < first + flySeconds * TICK_RATE; t++) {
            if (t === first) bits = INPUT_THRUST | (rand() < 0.5 ? INPUT_LEFT : INPUT_RIGHT);
            else if (t > first && (t - first) % 10 === 0) bits = (rand() < 0.75 ? INPUT_THRUST : 0) | [0, INPUT_LEFT, INPUT_RIGHT][Math.floor(rand() * 3)];
            else if (t < first) bits = 0;
            if (stepPlayer(s, bits, t, index, b + 1) === LifeEvent.Died) {
                if (t < first) r.beforeFirstInput++;
                else if (t < first + TICK_RATE) r.withinOneSecond++;
                else r.later++;
                break;
            }
        }
    }
    return r;
}
