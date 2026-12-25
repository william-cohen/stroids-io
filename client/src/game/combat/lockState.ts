import { LOCK_TICKS, LockKind, TICK_RATE, type LockView } from '@stroids/shared';

/** How far a lock that began on `since` has come at `tick`: 0 to 1, 1 once locked. */
export function lockProgress(since: number, tick: number): number {
    return Math.max(0, Math.min(1, (tick - since) / LOCK_TICKS));
}

/**
 * The lock as the HUD shows it at `tick`, or undefined for none. `tick` is the predicted tick:
 * a key pressed now reaches the server stamped with it, so the lock looks complete exactly
 * when a shot taken now would find it complete there (if the server still holds it).
 */
export function shownLock(lock: LockView, tick: number): { kind: LockKind; id: number; progress: number; locked: boolean } | undefined {
    if (lock.kind === LockKind.None) return undefined;
    const progress = lockProgress(lock.since, tick);
    return { kind: lock.kind, id: lock.id, progress, locked: progress >= 1 };
}

/** One ship locking us, as the warning shows it at `tick` (the predicted tick, as for our own lock). */
export interface ShownThreat {
    id: number;
    progress: number;
    locked: boolean;
    /** Seconds until it is locked, rounded up to a tenth; 0 once it is. */
    secondsLeft: number;
}

export function shownThreats(threats: ReadonlyMap<number, { since: number; locked: boolean }>, tick: number): ShownThreat[] {
    const out: ShownThreat[] = [];
    for (const [id, t] of threats) {
        // Locked once our clock passes the end, without waiting the round trip for the server to
        // say so: a warning may come early (the lock may have been lost meanwhile), never late.
        const progress = t.locked ? 1 : lockProgress(t.since, tick);
        const left = Math.max(0, (t.since + LOCK_TICKS - tick) / TICK_RATE);
        out.push({ id, progress, locked: progress >= 1, secondsLeft: progress >= 1 ? 0 : Math.ceil(left * 10) / 10 });
    }
    // The most dangerous first: locked, then nearest to it.
    return out.sort((a, b) => b.progress - a.progress);
}
