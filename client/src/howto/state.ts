import { INPUT_THRUST, type InputBits } from '@stroids/shared';

/** The part of `localStorage` the how-to card uses. */
export interface KeyValueStore {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export const SEEN_KEY = 'stroids.howto.seen';

/**
 * Whether the card is up. It starts up for a first-time visitor only: the first thrust or the ×
 * dismisses it and remembers that, and `?` shows it again without forgetting.
 */
export class HowtoState {
    private shown: boolean;
    private thrusting = false;

    /** `store` is undefined when storage is blocked: the card then shows on every visit. */
    constructor(private readonly store: KeyValueStore | undefined, private readonly onChange: (up: boolean) => void) {
        this.shown = !this.seen();
        onChange(this.shown);
    }

    get up(): boolean {
        return this.shown;
    }

    open(): void {
        this.set(true);
    }

    dismiss(): void {
        try {
            this.store?.setItem(SEEN_KEY, '1');
        } catch {
            // Storage is full or blocked: it shows again next visit, which is fine.
        }
        this.set(false);
    }

    toggle(): void {
        if (this.shown) this.dismiss();
        else this.open();
    }

    /** What the player holds this frame. A new thrust press sends the card away. */
    observe(bits: InputBits): void {
        const thrust = (bits & INPUT_THRUST) !== 0;
        if (thrust && !this.thrusting && this.shown) this.dismiss();
        this.thrusting = thrust;
    }

    private seen(): boolean {
        try {
            return this.store?.getItem(SEEN_KEY) === '1';
        } catch {
            return false;
        }
    }

    private set(up: boolean): void {
        if (up === this.shown) return;
        this.shown = up;
        this.onChange(up);
    }
}
