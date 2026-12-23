/**
 * Integer PRNG for the deterministic simulation. Only `Math.imul`, shifts, xor and one exact
 * division by 2^32 are used, so a seed gives the same numbers on every JS engine.
 */

/** Scramble two 32-bit integers into one (a murmur3-style finaliser). */
export function mix32(a: number, b: number): number {
    let h = (a ^ Math.imul(b, 0x9e3779b9)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
}

/** mulberry32: returns a function that yields floats in [0, 1) from a 32-bit seed. */
export function mulberry32(seed: number): () => number {
    let s = seed | 0;
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
