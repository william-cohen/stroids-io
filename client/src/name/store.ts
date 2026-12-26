import { cleanName } from '@stroids/shared';
import type { KeyValueStore } from '../howto/state';

export const NAME_KEY = 'stroids.name';

/** `localStorage` throws on access in some private modes. */
export function safeStorage(): Storage | undefined {
    try {
        return window.localStorage;
    } catch {
        return undefined;
    }
}

/**
 * The name this browser plays under (#109), kept as the how-to card's "seen" is: a visitor who has one skips the name
 * screen. With storage blocked it keeps nothing, and the screen shows each visit.
 */
export class NameStore {
    constructor(private readonly store: KeyValueStore | undefined = safeStorage()) {}

    /** The kept name, or undefined if there is none (or it is nothing the server would accept). */
    get(): string | undefined {
        try {
            return cleanName(this.store?.getItem(NAME_KEY)) || undefined;
        } catch {
            return undefined;
        }
    }

    save(name: string): void {
        try {
            this.store?.setItem(NAME_KEY, name);
        } catch {
            // Full or blocked: the screen shows again next visit, which is fine.
        }
    }
}

/** A name to start from, so Enter straight away works. */
export function suggestName(random: () => number = Math.random): string {
    return `Pilot${100 + Math.floor(random() * 900)}`;
}
