import { INPUT_LEFT, INPUT_RIGHT, INPUT_THRUST, type InputBits } from '@stroids/shared';

/** Held keys or buttons, read as the sim's input bits. */
class Controls {
    protected thrust = false;
    protected left = false;
    protected right = false;
    /** Called whenever a key goes down or up. */
    onChange: () => void = () => {};

    bits(): InputBits {
        return (this.thrust ? INPUT_THRUST : 0) | (this.left ? INPUT_LEFT : 0) | (this.right ? INPUT_RIGHT : 0);
    }

    protected set(key: 'thrust' | 'left' | 'right', down: boolean): void {
        if (this[key] === down) return;
        this[key] = down;
        this.onChange();
    }
}

export default Controls;
