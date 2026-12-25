import { INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, type InputBits } from '@stroids/shared';

/**
 * A tap of fire is held at least this long (6 ticks): inputs go only on change, so a tap shorter
 * than a frame could fall between two, and one input that came late would lose it.
 */
export const FIRE_TAP_MS = 200;

export type ControlKey = 'thrust' | 'left' | 'right' | 'fire' | 'missile';

/** Held keys or buttons, read as the sim's input bits. */
class Controls {
    protected thrust = false;
    protected left = false;
    protected right = false;
    protected fire = false;
    protected missile = false;
    /** Fire (and the missile) stays held until then, after a tap (see FIRE_TAP_MS). */
    private fireUntil = 0;
    private missileUntil = 0;

    bits(now = performance.now()): InputBits {
        return (this.thrust ? INPUT_THRUST : 0) | (this.left ? INPUT_LEFT : 0) | (this.right ? INPUT_RIGHT : 0)
            | (this.fire || now < this.fireUntil ? INPUT_FIRE_LASER : 0)
            | (this.missile || now < this.missileUntil ? INPUT_FIRE_MISSILE : 0);
    }

    protected set(key: ControlKey, down: boolean): void {
        if (key === 'fire' && down && !this.fire) this.fireUntil = performance.now() + FIRE_TAP_MS;
        if (key === 'missile' && down && !this.missile) this.missileUntil = performance.now() + FIRE_TAP_MS;
        this[key] = down;
    }

    /** Press or release from outside (the HUD's phone button). */
    press(key: 'fire' | 'missile', down: boolean): void {
        this.set(key, down);
    }
}

export default Controls;
