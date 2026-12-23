import type { ShipState } from './ship';

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

export const HASH_SEED = 0x811c9dc5;

function mix(h: number, word: number): number {
    // FNV-1a over the four bytes of `word`.
    for (let i = 0; i < 4; i++) {
        h ^= (word >>> (i * 8)) & 0xff;
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

function floatBits(x: number): number {
    f32[0] = x;
    return u32[0];
}

/** Fold a ship's exact bits into hash `h` (FNV-1a). Chain it across ticks to hash a replay. */
export function hashShip(s: ShipState, h = HASH_SEED): number {
    h = mix(h, floatBits(s.x));
    h = mix(h, floatBits(s.y));
    h = mix(h, floatBits(s.vx));
    h = mix(h, floatBits(s.vy));
    h = mix(h, s.angle);
    return mix(h, s.thrusting ? 1 : 0);
}
