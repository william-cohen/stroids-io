/**
 * Life and death: a ship against the asteroid field, its score, and where it respawns.
 *
 * Like the rest of the sim this is deterministic. The asteroids are a pure function of the
 * tick, inputs are tick-stamped, and the spawn point is drawn from an integer PRNG keyed on
 * (seed, ship id, tick). So the client can run `stepPlayer` in its prediction and meet the
 * same rocks, die on the same tick and come back at the same point as the server. The only
 * math is what `asteroidsNear` uses (`+ - * /` on doubles) and `Math.fround`.
 */
import { GAME_SIZE, TICK_RATE } from '../constants';
import { asteroidsNear, isSmallRock, type NearIndex } from './asteroids';
import { mix32, mulberry32 } from './rng';
import { INPUT_THRUST, resetLoadout, stepShip, type InputBits, type ShipState } from './ship';
import { BUBBLE_RECHARGE_TICKS, NO_EFFECTS, absorbedBolt, applyGains, bubbleUp, killingHit, type Effect } from './effects';

/** The ship's collision circle (2019: `Player.SIZE` 20). */
export const SHIP_RADIUS = 20;
/** Dead for this many ticks (3 s), then back. */
export const RESPAWN_TICKS = 3 * TICK_RATE;
/** +1 point every this many ticks alive: 10 points a second, as in 2019. */
export const SCORE_EVERY_TICKS = 3;
/**
 * Spawn protection lasts until the player's first thrust (however long that takes), then this
 * many more ticks (1 s), so the first thrust can't be the fatal one. Thrust, not any key: the
 * how-to-play card closes on the first thrust too, so the card and the shield end together.
 */
export const SHIELD_LINGER_TICKS = TICK_RATE;
/** A spawn point has no asteroid within this distance on the tick it is used. */
export const SPAWN_CLEAR = 200;
/** Spawn points stay this far from the walls. */
const SPAWN_MARGIN = 500;
const SPAWN_TRIES = 32;

/**
 * What a step did to the ship's life. Died is a rock; Killed is a hit (an Effect), the server's own
 * word, which no hold or grace ever stops. Stopped: the ship lives, and its bubble stopped a small
 * rock (`ship.rammed`), which the server then breaks for everyone (#112).
 */
export const LifeEvent = { None: 0, Died: 1, Respawned: 2, Killed: 3, Stopped: 4 } as const;
export type LifeEvent = (typeof LifeEvent)[keyof typeof LifeEvent];

let found = false;
const onRock = (): void => { found = true; };

function rockWithin(index: NearIndex, tick: number, x: number, y: number, r: number): boolean {
    found = false;
    asteroidsNear(index, tick, x, y, r, onRock);
    return found;
}

let touching = 0;
let touched = -1;
let skipRock = -1;
const onTouch = (i: number): void => {
    if (i === skipRock) return;
    touching++;
    touched = i;
};

/** How many rocks but `except` touch the ship at `tick`; the last one found is `touched`. */
function rocksTouching(ship: ShipState, index: NearIndex, tick: number, except: number): number {
    touching = 0;
    touched = -1;
    skipRock = except;
    asteroidsNear(index, tick, ship.x, ship.y, SHIP_RADIUS, onTouch);
    return touching;
}

/**
 * What the last `stepPlayer` call's bubble did, for a caller that must know straight after it (the
 * server, crediting a kill): `stopped` is the rock it stopped on that tick, or -1. It is set even when
 * a hit then killed the ship on the same tick, so the bubble was already down for that hit.
 */
export const lastStep = { stopped: -1 };

/**
 * Whether the ship's circle touches any asteroid's circle at `tick` (circle against circle,
 * touching counts). Throws a RangeError if the ship's position or `tick` isn't finite.
 */
export function shipHitsAsteroid(ship: ShipState, index: NearIndex, tick: number): boolean {
    return rockWithin(index, tick, ship.x, ship.y, SHIP_RADIUS);
}

/**
 * Put `s` at a point clear of asteroids at `tick`, alive, still, with score 0. The point is
 * drawn from (field seed, `id`, `tick`), so everyone who knows those gets the same one. If
 * no candidate is clear (it never happens with 500 rocks) the last one is used.
 */
export function spawnShip(s: ShipState, index: NearIndex, id: number, tick: number): void {
    const rand = mulberry32(mix32(mix32(index.field.seed, id), tick >>> 0));
    const span = GAME_SIZE - 2 * SPAWN_MARGIN;
    let x = 0;
    let y = 0;
    for (let i = 0; i < SPAWN_TRIES; i++) {
        x = Math.fround(SPAWN_MARGIN + rand() * span);
        y = Math.fround(SPAWN_MARGIN + rand() * span);
        if (!rockWithin(index, tick, x, y, SPAWN_CLEAR)) break;
    }
    s.x = x;
    s.y = y;
    s.vx = 0;
    s.vy = 0;
    s.thrusting = false;
    s.alive = true;
    s.respawnTick = tick;
    s.score = 0;
    s.grace = false;
    s.shielded = true;
    s.shieldLinger = 0;
    resetLoadout(s);
}

/** Kill `s` on `tick`: it stays where it died, still, until `tick + RESPAWN_TICKS`. */
export function killShip(s: ShipState, tick: number): void {
    s.alive = false;
    s.respawnTick = tick + RESPAWN_TICKS;
    s.vx = 0;
    s.vy = 0;
    s.thrusting = false;
    s.score = 0;
    s.grace = false;
    s.shielded = false;
    s.shieldLinger = 0;
    resetLoadout(s);
}

/**
 * One tick of one player: the server's rule and the predictor's. A dead ship ignores input
 * and respawns on its `respawnTick`. A live one flies (`stepShip`), then meets the asteroids
 * as they are at `tick`: touching one kills it, unless it has `grace`, which lasts until the
 * first tick it touches none, or is `shielded`: a fresh spawn, with no time limit until its
 * first thrust (this tick's counts; turning alone changes nothing), then SHIELD_LINGER_TICKS
 * more (the thrust's tick is the first of them, so the shield ends on tick first + SHIELD_LINGER_TICKS). The shield hands
 * over to grace, so a rock that drifted onto the ship while it was shielded doesn't kill it
 * the tick the shield drops. Surviving a tick scores, unless the ship is shielded: a ship
 * can't collect points by sitting still.
 *
 * A bubble that is up (#112) stops one small rock: if the only rock touching the ship is small, the
 * bubble pops instead of the ship dying (down for BUBBLE_RECHARGE_TICKS, as for a bolt), and that rock
 * (`rammed`) can't touch the ship again while the bubble is down. Two rocks at once, or a bigger one,
 * still kill, and so does any rock while the bubble is down. Grace and spawn protection come first: a
 * touch they cover costs no bubble. The rock itself is not broken here: the server breaks it
 * TELEGRAPH_TICKS later, announced to everyone, so every prediction meets the same field.
 *
 * `effects` are what lands on the ship this tick (see effects.ts). A live ship takes them after it
 * has flown and met the rocks: upgrades, then points, then hits. A hit kills (Killed), whatever
 * grace says, unless the ship is spawn-protected or the hit is the one bolt its bubble takes (see
 * effects.ts). A dead ship ignores them, but on its respawn tick
 * it spawns and then takes its upgrades and points.
 */
export function stepPlayer(
    s: ShipState, bits: InputBits, tick: number, index: NearIndex, id: number, effects: readonly Effect[] = NO_EFFECTS,
): LifeEvent {
    lastStep.stopped = -1;
    if (!s.alive) {
        if (tick < s.respawnTick) return LifeEvent.None;
        spawnShip(s, index, id, tick);
        applyGains(s, effects);
        return LifeEvent.Respawned;
    }
    if (s.shielded) {
        if (s.shieldLinger > 0) {
            if (--s.shieldLinger === 0) {
                s.shielded = false;
                s.grace = true;
            }
        } else if ((bits & INPUT_THRUST) !== 0) {
            s.shieldLinger = SHIELD_LINGER_TICKS;
        }
    }
    // The rock the bubble stopped is harmless only while the bubble is down: by the time it is back that
    // rock has long been gone (broken TELEGRAPH_TICKS after the touch, and away till it next crosses the seam).
    if (s.rammed >= 0 && tick >= s.bubbleReadyTick) s.rammed = -1;
    stepShip(s, bits);
    let stopped = -1;
    const touches = rocksTouching(s, index, tick, s.rammed);
    if (touches > 0) {
        if (!s.grace && !s.shielded) {
            if (touches > 1 || !bubbleUp(s, tick) || !isSmallRock(index.field, touched)) {
                killShip(s, tick);
                return LifeEvent.Died;
            }
            stopped = touched;
            s.rammed = touched;
            s.bubbleReadyTick = tick + BUBBLE_RECHARGE_TICKS;
            lastStep.stopped = touched;
        }
    } else {
        s.grace = false;
    }
    if (!s.shielded && (tick - s.respawnTick) % SCORE_EVERY_TICKS === 0) s.score++;
    const quiet = stopped >= 0 ? LifeEvent.Stopped : LifeEvent.None;
    if (effects.length === 0) return quiet;
    applyGains(s, effects);
    // A spawn-protected ship takes no hit, and its bubble none either. Otherwise a bubble that is up
    // takes one Bolt (never a Pierce) and is down until BUBBLE_RECHARGE_TICKS from this tick; the
    // other hits land as they would. A bubble that stopped a rock this tick is down already.
    if (s.shielded) return LifeEvent.None;
    const up = bubbleUp(s, tick);
    if (killingHit(effects, up)) {
        killShip(s, tick);
        return LifeEvent.Killed;
    }
    if (up && absorbedBolt(effects)) s.bubbleReadyTick = tick + BUBBLE_RECHARGE_TICKS;
    return quiet;
}
