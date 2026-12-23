import { SIN_TABLE } from './sinTable';

/**
 * Binary angles: a full turn is ANGLE_UNITS, an integer in [0, ANGLE_UNITS).
 * 0 points along +x and angles grow clockwise on screen (y points down), as in 2019.
 * The sim never calls Math.sin/cos (their bits differ between engines); it reads a
 * committed float32 table instead.
 */
export const ANGLE_UNITS = 4096;
const QUARTER = ANGLE_UNITS / 4;
const MASK = ANGLE_UNITS - 1;

const table = Float32Array.from(SIN_TABLE);

/** Wrap any integer angle into [0, ANGLE_UNITS). */
export function wrapAngle(a: number): number {
    return a & MASK;
}

export function sinA(a: number): number {
    a &= MASK;
    if (a < QUARTER) return table[a];
    if (a < 2 * QUARTER) return table[2 * QUARTER - a];
    if (a < 3 * QUARTER) return -table[a - 2 * QUARTER];
    return -table[ANGLE_UNITS - a];
}

export function cosA(a: number): number {
    return sinA(a + QUARTER);
}

/** For drawing only: binary angle to radians. */
export function angleToRadians(a: number): number {
    return (a * 2 * Math.PI) / ANGLE_UNITS;
}

/** Signed shortest difference a - b, in (-ANGLE_UNITS/2, ANGLE_UNITS/2]. */
export function angleDelta(a: number, b: number): number {
    const d = (a - b) & MASK;
    return d > ANGLE_UNITS / 2 ? d - ANGLE_UNITS : d;
}
