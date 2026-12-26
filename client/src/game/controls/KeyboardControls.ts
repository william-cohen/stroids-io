import Controls, { type ControlKey } from './Controls';

const KEYS: Record<string, ControlKey> = {
    ArrowUp: 'thrust', KeyW: 'thrust',
    ArrowLeft: 'left', KeyA: 'left',
    ArrowRight: 'right', KeyD: 'right',
    KeyQ: 'fire',
    KeyE: 'missile',
};

class KeyboardControls extends Controls {
    constructor() {
        super();
        const handle = (down: boolean) => (e: KeyboardEvent) => {
            const key = KEYS[e.code];
            if (!key) return;
            e.preventDefault();
            this.set(key, down);
        };
        document.addEventListener('keydown', handle(true));
        document.addEventListener('keyup', handle(false));
        // Keys held while the tab loses focus never see their keyup.
        window.addEventListener('blur', () => {
            this.set('thrust', false);
            this.set('left', false);
            this.set('right', false);
            this.set('fire', false);
            this.set('missile', false);
        });
    }
}

export default KeyboardControls;
