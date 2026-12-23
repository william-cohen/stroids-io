/** Width and height of the square game world, in world units. Ships stay inside [0, GAME_SIZE]². */
export const GAME_SIZE = 10000;

/** Simulation ticks per second, on the server and in the client's prediction. */
export const TICK_RATE = 30;

/** Milliseconds per tick. */
export const TICK_MS = 1000 / TICK_RATE;

/** The server sends each client a snapshot every this many ticks (30 / 2 = 15 Hz). */
export const SNAPSHOT_EVERY = 2;

/** Entities within this distance of a player are sent to that player. */
export const VIEW_RADIUS = 1000;

/** A ship already in view stays in view until it is this much farther than VIEW_RADIUS, so one hovering at the edge doesn't flicker. */
export const VIEW_LEAVE_MARGIN = 100;

/** Other ships are drawn this many ticks (3 = 100 ms) behind the newest snapshot, between the two around that time. Tunable. */
export const INTERP_DELAY_TICKS = 3;

/** Asteroids in the world. The field is a pure function of the seed, so this is the whole cost. */
export const ASTEROID_COUNT = 500;

/** A fixed asteroid seed for tests and benchmarks. The live world's seed comes in `Welcome`. */
export const ASTEROID_SEED = 0x57401d5;
