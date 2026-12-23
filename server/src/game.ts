import { GAME_SIZE } from '@stroids/shared';
import type { GameState, InputState, PlayerState } from '@stroids/shared';

export interface Player {
    id: string;
    name: string;
    /** Latest keys held; read by `update` once physics exists. */
    input: InputState;
    score: number;
    state: PlayerState;
}

const NO_KEYS: InputState = [false, false, false, false];

/**
 * The simulation. Knows nothing about sockets or timers: the server feeds it
 * events, calls `update(dt)` once per tick and `snapshots(now)` once per
 * snapshot interval, and sends whatever comes back.
 */
export class Game {
    private readonly players = new Map<string, Player>();

    get playerCount(): number {
        return this.players.size;
    }

    /** Add a player, or reset the existing one with this id to a fresh spawn. */
    join(id: string, name: string): Player {
        const player: Player = {
            id,
            name,
            input: NO_KEYS,
            score: 0,
            state: {
                id,
                thrust: false,
                alive: true,
                x: Math.random() * GAME_SIZE,
                y: Math.random() * GAME_SIZE,
                vx: 0,
                vy: 0,
                rotation: 0,
            },
        };
        this.players.set(id, player);
        return player;
    }

    leave(id: string): void {
        this.players.delete(id);
    }

    setInput(id: string, input: InputState): void {
        const player = this.players.get(id);
        if (player) player.input = input;
    }

    nameOf(id: string): string | undefined {
        return this.players.get(id)?.name;
    }

    /** Advance the simulation by `dt` seconds. */
    update(_dt: number): void {
        // Next task: apply input to players, move players, resolve collisions
        // (asteroids come from asteroidsNear in @stroids/shared).
    }

    /** One GameState per joined player, keyed by player id. */
    snapshots(timestamp: number): Map<string, GameState> {
        const leader = this.leaderId();
        const out = new Map<string, GameState>();
        for (const player of this.players.values()) {
            // TODO(culling): once enemies exist, fill this from the spatial grid with
            // entities within VIEW_RADIUS of player.state. Asteroids are never sent.
            out.set(player.id, {
                timestamp,
                player: player.state,
                score: player.score,
                leader,
                enemies: [],
            });
        }
        return out;
    }

    private leaderId(): string | undefined {
        let best: Player | undefined;
        for (const player of this.players.values()) {
            if (!best || player.score > best.score) best = player;
        }
        return best?.id;
    }
}
