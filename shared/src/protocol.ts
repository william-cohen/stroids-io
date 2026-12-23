/**
 * The wire protocol between client and server (socket.io events and payloads).
 *
 * This is the protocol the 2019 client and Java server spoke on their `nearby`
 * branches, minus the unused add_player / remove_player events, plus a
 * `latency` ack that replaces socket.io 1.x's removed `pong` event.
 */

/** Held keys, in order: thrust (W/up), rotate left (A/left), S (unused), rotate right (D/right). */
export type InputState = [w: boolean, a: boolean, s: boolean, d: boolean];

export interface PlayerState {
    id: string;
    /** Only sent by older servers; current clients look names up with `nameOf`. */
    name?: string;
    thrust: boolean;
    alive: boolean;
    x: number;
    y: number;
    vx: number;
    vy: number;
    rotation: number;
}

export interface AsteroidState {
    id: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
}

/** Per-player snapshot, culled to entities within VIEW_RADIUS of the player. */
export interface GameState {
    /** Server time in ms when the snapshot was taken (see TimeSyncReply). */
    timestamp: number;
    player: PlayerState;
    score: number;
    /** Id of the highest-scoring player, if any. */
    leader?: string;
    enemies: PlayerState[];
    asteroids: AsteroidState[];
}

export interface PlayerInfo {
    id: string;
    username: string;
}

export interface TimeSyncRequest {
    /** Client clock (ms) when the request was sent. */
    t0: number;
}

export interface TimeSyncReply {
    /** Echo of the request's t0. */
    t0: number;
    /** Server clock (ms) when the request was handled. */
    t1: number;
}

export interface ClientToServerEvents {
    join: (name: string) => void;
    input: (keys: InputState) => void;
    nameOf: (id: string) => void;
    ts_0: (request: TimeSyncRequest) => void;
    /** Round-trip latency probe: the server calls `ack` straight away. */
    latency: (ack: () => void) => void;
}

export interface ServerToClientEvents {
    message: (text: string) => void;
    state: (state: GameState) => void;
    nameIs: (info: PlayerInfo) => void;
    ts_1: (reply: TimeSyncReply) => void;
}
