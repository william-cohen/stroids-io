import { MAX_NAME_LENGTH, cleanName } from '@stroids/shared';
import { FONT } from '../game/font';
import '../howto/howto.css';
import './name.css';

/**
 * The name card (#109), in the how-to card's style: light type on a dark backing between soft green corner
 * brackets, a field and one green button. It is plain DOM, outside the canvas, so the phone's keyboard,
 * paste and IME work as in any page, and it takes no key from the game: every key event in it stops here.
 */
export interface NameCardOptions {
    /** 'first' is the screen before joining: centred, nothing to cancel. 'rename' hangs from the key at the top right. */
    mode: 'first' | 'rename';
    /** What the field holds when it opens. */
    value: string;
    /** What an empty field means: the suggestion, or the name already kept. */
    fallback: string;
    /** The name was chosen (already cleaned, never empty). */
    onSubmit: (name: string) => void;
    /** Escape or ×, rename only. */
    onCancel?: () => void;
}

export class NameCard {
    readonly el = document.createElement('div');
    private readonly field = document.createElement('input');
    private readonly count = document.createElement('span');

    constructor(private readonly opts: NameCardOptions) {
        const { mode } = opts, first = mode === 'first';
        this.el.className = `name-card ${mode}`;
        this.el.setAttribute('role', 'dialog');
        this.el.setAttribute('aria-label', first ? 'Choose your name' : 'Change your name');
        this.el.style.fontFamily = `"${FONT}", monospace`;
        this.el.innerHTML = `
            <div class="title">${first ? 'WHAT SHOULD WE CALL YOU?' : 'CHANGE YOUR NAME'}</div>
            <input class="field" type="text" name="stroids-name" autocomplete="off" autocapitalize="words" autocorrect="off"
                spellcheck="false" enterkeyhint="${first ? 'go' : 'done'}" aria-label="Your name" />
            <div class="row"><span class="hint"></span><span class="count"></span></div>
            <button class="go" type="button">${first ? 'PLAY' : 'SAVE'}</button>
            ${first ? '' : '<button class="x" type="button" aria-label="Close">x</button>'}`;
        (this.el.querySelector('.hint') as HTMLElement).textContent = first ? 'Change it any time, top right.' : 'Your ship and score stay.';
        this.field = this.el.querySelector('.field') as HTMLInputElement;
        this.count = this.el.querySelector('.count') as HTMLElement;
        this.field.value = opts.value;
        this.field.placeholder = opts.fallback;
        this.syncCount();

        this.field.addEventListener('input', (e) => {
            // Sixteen characters as the server counts them (code points), not the field's own UTF-16 `maxlength`.
            // Not mid-composition: an IME's half-typed text is its own.
            if (!(e as InputEvent).isComposing) {
                const cps = Array.from(this.field.value);
                if (cps.length > MAX_NAME_LENGTH) this.field.value = cps.slice(0, MAX_NAME_LENGTH).join('');
            }
            this.syncCount();
        });
        // Typing replaces what is there (a tap on a phone only puts the caret in).
        // At once, and again a moment later for the browsers that move the caret after focus (only if nothing was typed meanwhile).
        this.field.addEventListener('focus', () => {
            const shown = this.field.value;
            this.field.select();
            setTimeout(() => {
                if (this.field.value === shown) this.field.setSelectionRange(0, shown.length);
            }, 0);
        });
        this.field.addEventListener('compositionend', () => this.field.dispatchEvent(new Event('input')));
        // Nothing typed here reaches the game: not WASD, Q, E, the arrows or ?. The listeners on the document never see it.
        for (const type of ['keydown', 'keyup', 'keypress'] as const) {
            this.el.addEventListener(type, (e) => {
                e.stopPropagation();
                if (type !== 'keydown') return;
                const k = e as KeyboardEvent;
                if (k.key === 'Enter' && !k.isComposing) {
                    k.preventDefault();
                    this.submit();
                } else if (k.key === 'Escape' && !first) {
                    k.preventDefault();
                    opts.onCancel?.();
                }
            });
        }
        (this.el.querySelector('.go') as HTMLButtonElement).addEventListener('click', () => this.submit());
        this.el.querySelector('.x')?.addEventListener('click', () => opts.onCancel?.());
        // A tap on the card is the card's: it must not reach the game behind it.
        this.el.addEventListener('pointerdown', (e) => e.stopPropagation());
    }

    /** Put the card in `parent` (the page's body unless the screen holds it); `focus` also puts the caret in the field with its name selected. */
    mount(focus: boolean, parent: HTMLElement = document.body): void {
        parent.appendChild(this.el);
        if (focus) this.focus();
    }

    focus(): void {
        this.field.focus({ preventScroll: true });
        this.field.select();
    }

    /** The field's name as the server will keep it; an empty field is the fallback. */
    private chosen(): string {
        return cleanName(this.field.value) || this.opts.fallback;
    }

    private submit(): void {
        this.field.blur();
        this.opts.onSubmit(this.chosen());
    }

    private syncCount(): void {
        this.count.textContent = `${Array.from(this.field.value).length}/${MAX_NAME_LENGTH}`;
    }

    /** Show the card with `value` in the field. */
    open(value: string): void {
        this.field.value = value;
        this.syncCount();
        this.el.classList.add('up');
        this.focus();
    }

    close(): void {
        this.el.classList.remove('up');
        this.field.blur();
    }

    remove(): void {
        this.el.remove();
    }
}
