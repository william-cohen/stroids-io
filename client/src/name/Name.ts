import { NameCard } from './NameCard';
import { drift } from './Sky';
import { FONT } from '../game/font';
import { place } from '../howto/Howto';
import { renameKey } from '../game/hud/layout';

/**
 * The first visit's screen: the name card alone on the black page, before the game joins (#109). Resolves with
 * the name once PLAY or Enter is pressed. The field already holds `suggestion`, so Enter straight away works.
 * A touch screen does not focus the field (the keyboard would take half the screen before anyone read a word):
 * a tap does.
 */
export function askName(suggestion: string, mobile: boolean): Promise<string> {
    return new Promise((resolve) => {
        // STROIDS over the card, a slow sky behind both: all up before the game's renderer is, and gone when PLAY is pressed.
        const screen = document.createElement('div');
        screen.className = 'name-screen';
        screen.style.fontFamily = `"${FONT}", monospace`;
        const sky = document.createElement('canvas');
        sky.className = 'sky';
        const logo = document.createElement('div');
        logo.className = 'logo';
        logo.textContent = 'STROIDS';
        screen.append(sky, logo);
        const stop = drift(sky);
        const card = new NameCard({
            mode: 'first', value: suggestion, fallback: suggestion,
            onSubmit: (name) => {
                stop();
                screen.remove();
                resolve(name);
            },
        });
        document.body.appendChild(screen);
        card.mount(!mobile, screen);
    });
}

export interface RenameContext {
    canvas: HTMLCanvasElement;
    /** The name now, for the field to start from. */
    current: () => string;
    /** A new name was chosen: it is already cleaned, and not the current one. */
    onRename: (name: string) => void;
    /** The field opened or closed: the game stops hearing keys while it is open. */
    onTyping: (open: boolean) => void;
}

/**
 * The rename key, top right (#109): the "?" key's twin, a pencil in a 26 px outline, green while its card is up. The
 * card hangs under it, as the how-to card hangs by the ship. Escape, ×, a tap outside it or the key again closes the card
 * and keeps the old name.
 */
export function makeRename(ctx: RenameContext): { readonly open: boolean; box(): DOMRect | undefined } {
    let open = false;
    const card = new NameCard({
        mode: 'rename', value: ctx.current(), fallback: ctx.current(),
        onSubmit: (name) => {
            close();
            if (name !== ctx.current()) ctx.onRename(name);
        },
        onCancel: () => close(),
    });
    const key = document.createElement('button');
    key.className = 'howto-reopen name-key';
    key.type = 'button';
    key.title = 'Change your name';
    key.setAttribute('aria-label', 'Change your name');
    key.innerHTML = '<svg viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" shape-rendering="crispEdges"><path d="M2 12l.8-3L9.6 2.2l2.2 2.2L5 11.2zM8.4 3.4l2.2 2.2"/></svg>';
    place(key, ctx.canvas, (r) => {
        const k = renameKey(r.width);
        return { left: r.left + k.x, top: r.top + k.y };
    });
    key.addEventListener('click', (e) => {
        e.stopPropagation();
        if (open) close();
        else show();
        // The card has the keyboard now; a focused key would answer Space and Enter too.
        key.blur();
    });
    // Anything pressed outside the card and its key means "never mind".
    document.addEventListener('pointerdown', (e) => {
        if (open && !card.el.contains(e.target as Node) && !key.contains(e.target as Node)) close();
    }, true);
    document.addEventListener('keydown', (e) => {
        if (open && e.key === 'Escape') close();
    });
    document.body.appendChild(key);
    card.mount(false);

    function show(): void {
        open = true;
        // Held keys and buttons are let go before the first letter is typed.
        ctx.onTyping(true);
        key.classList.add('up');
        document.body.classList.add('renaming');
        card.open(ctx.current());
    }

    function close(): void {
        if (!open) return;
        open = false;
        card.close();
        key.classList.remove('up');
        document.body.classList.remove('renaming');
        ctx.onTyping(false);
    }

    return { get open() { return open; }, box: () => (open ? card.el.getBoundingClientRect() : undefined) };
}

