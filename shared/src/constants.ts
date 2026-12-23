/** Width and height of the square game world, in world units. */
export const GAME_SIZE = 10000;

/** Server simulation ticks per second. */
export const TICK_RATE = 30;

/** The server sends a state snapshot every this many ticks (30 / 5 = 6 Hz). */
export const TICKS_PER_SNAPSHOT = 5;

/** Snapshots per second the client should expect. */
export const SNAPSHOT_RATE = TICK_RATE / TICKS_PER_SNAPSHOT;

/** Entities within this distance of a player are sent to that player. */
export const VIEW_RADIUS = 1000;

/** Port the game server listens on by default. */
export const DEFAULT_SERVER_PORT = 3001;

/** Asteroids in the world. The field is a pure function of the seed, so this is the whole cost. */
export const ASTEROID_COUNT = 500;

/** Seed for the asteroid field. The server will send the real one in `Welcome`; until then everyone uses this. */
export const ASTEROID_SEED = 0x57401d5;

/** When tick 0 happened, in ms since the Unix epoch (2026-01-01T00:00:00Z). Same story as the seed. */
export const DEV_EPOCH_MS = 1767225600000;
