import type { InputState, TimeSyncRequest } from '@stroids/shared';

export const MAX_NAME_LENGTH = 16;
export const DEFAULT_NAME = 'Anonymous';

/** Everything off the wire is untrusted: these turn `unknown` into protocol types or undefined. */

export function sanitizeName(raw: unknown): string {
    if (typeof raw !== 'string') return DEFAULT_NAME;
    // Drop control characters, trim, then cap at 16 code points (not UTF-16 units).
    const name = Array.from(raw.replace(/\p{Cc}/gu, '').trim())
        .slice(0, MAX_NAME_LENGTH)
        .join('')
        .trim();
    return name || DEFAULT_NAME;
}

export function parseInput(raw: unknown): InputState | undefined {
    if (!Array.isArray(raw) || raw.length !== 4) return undefined;
    if (!raw.every((key) => typeof key === 'boolean')) return undefined;
    return [raw[0], raw[1], raw[2], raw[3]];
}

export function parseTimeSync(raw: unknown): TimeSyncRequest | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { t0 } = raw as { t0?: unknown };
    return typeof t0 === 'number' && Number.isFinite(t0) ? { t0 } : undefined;
}

export function parseId(raw: unknown): string | undefined {
    return typeof raw === 'string' ? raw : undefined;
}
