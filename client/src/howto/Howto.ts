import { LOCK_TICKS, TICK_RATE, type InputBits } from '@stroids/shared';
import { FONT } from '../game/font';
import { isPhone, safe } from '../game/hud/layout';
import { HowtoState } from './state';
import './howto.css';

/**
 * The first-time "how to play" card: a small DOM card beside your ship (below it on a phone),
 * with a tail pointing at the ship. Turning leaves it up; the first thrust, the × or `?` sends
 * it away, and `?` or the "?" button brings it back. It is shown on the first visit only.
 */
export interface Howto {
    /** Call every frame with what the player holds. */
    frame(bits: InputBits): void;
}

export interface HowtoContext {
    canvas: HTMLCanvasElement;
    mobile: boolean;
}

export function makeHowto(ctx: HowtoContext): Howto {
    const card = new ShipCard(ctx);
    let button: HTMLButtonElement | undefined;
    const state = new HowtoState(storage(), (up) => {
        card.show(up);
        button?.classList.toggle('up', up);
    });
    card.onClose = () => state.dismiss();
    const toggle = () => state.toggle();
    button = reopenButton(ctx, toggle);
    button.classList.toggle('up', state.up);
    document.addEventListener('keydown', (e) => {
        // `?` is Shift+/ . The card never takes focus, so the game keeps every other key.
        if (e.key === '?' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) toggle();
    });
    return { frame: (bits) => state.observe(bits) };
}

/** `localStorage` throws on access in some private modes. */
function storage(): Storage | undefined {
    try {
        return window.localStorage;
    } catch {
        return undefined;
    }
}

/** Keep a fixed element placed relative to the canvas's box. */
function place(el: HTMLElement, canvas: HTMLCanvasElement, at: (r: DOMRect) => { left: number; top: number; width?: number }): void {
    const apply = () => {
        const p = at(canvas.getBoundingClientRect());
        el.style.left = `${p.left}px`;
        el.style.top = `${p.top}px`;
        if (p.width !== undefined) el.style.width = `${p.width}px`;
    };
    apply();
    window.addEventListener('resize', apply);
}

/** The "?" that brings the card back: bottom right on a desktop, top right under the leader on a phone. */
function reopenButton(ctx: HowtoContext, toggle: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'howto-reopen';
    b.textContent = '?';
    b.title = 'How to play (?)';
    b.setAttribute('aria-label', 'How to play');
    b.style.fontFamily = `"${FONT}", monospace`;
    place(b, ctx.canvas, (r) => (isPhone(r.width) ? { left: r.right - Math.max(14, safe.right) - 26, top: r.top + 38 } : { left: r.right - 50, top: r.bottom - 50 }));
    b.addEventListener('click', (e) => {
        e.stopPropagation();
        toggle();
        // Keep the keyboard with the game: a focused button would also answer Space and Enter.
        b.blur();
    });
    document.body.appendChild(b);
    return b;
}

const kbd = (k: string) => `<kbd>${k}</kbd>`;
/** Arrow keys drawn as small arrows: the font's Latin subset has no ← ↑ →. */
const ARROWS = {
    up: 'M4 0h2v1h1v1h1v1h1v1H6v6H4V4H1V3h1V2h1V1h1z',
    left: 'M0 4h1V3h1V2h1V1h1v3h6v2H4v3H3V8H2V7H1V6H0z',
    right: 'M10 4H9V3H8V2H7V1H6v3H0v2h6v3h1V8h1V7h1V6h1z',
};
const arrow = (d: keyof typeof ARROWS) =>
    `<kbd class="arw" aria-label="${d} arrow"><svg viewBox="0 0 10 10" width="0.9em" height="0.9em" shape-rendering="crispEdges"><path fill="currentColor" d="${ARROWS[d]}"/></svg></kbd>`;

class ShipCard {
    private readonly el = document.createElement('div');
    onClose: () => void = () => {};

    constructor({ canvas, mobile }: HowtoContext) {
        const line = (keys: string, what: string) => `<div class="line"><span class="keys">${keys}</span>${what}</div>`;
        const controls = mobile
            ? line(kbd('^'), 'hold to thrust') + line(kbd('&lt;') + kbd('&gt;'), 'hold to turn') + line(kbd('LASER'), 'fire, once locked')
                + line(kbd('MISSILE'), 'if you have one: it homes')
            : line(kbd('W') + arrow('up'), 'thrust') + line(kbd('A') + kbd('D'), 'turn') + line(kbd('Q'), 'fire the laser, once locked')
                + line(kbd('E'), 'a missile, if you have one: it homes');
        this.el.className = 'howto-b';
        this.el.setAttribute('role', 'note');
        this.el.style.fontFamily = `"${FONT}", monospace`;
        this.el.innerHTML = `
            <div class="title">HOW TO PLAY</div>
            ${controls}
            <div class="rule">Point your nose at a ship: in the green cone for ${LOCK_TICKS / TICK_RATE} s, it locks on.</div>
            <div class="rule">One hit kills, rocks too. Dying loses your upgrades.</div>
            <div class="rule">Shoot a <span class="violet">violet rock</span> and fly into its drop: more bolts, a shield, speed, missiles.</div>
            <div class="go">thrust and you're off <span class="arrow">&gt;</span></div>
            <button class="x" aria-label="Close">x</button>`;
        const x = this.el.querySelector('.x') as HTMLButtonElement;
        x.addEventListener('click', () => {
            this.onClose();
            x.blur();
        });
        // Up and to the right of the ship (the camera keeps it at the canvas's centre); on a phone,
        // or in any window too narrow for that, centred near the top.
        place(this.el, canvas, (r) => {
            const w = Math.min(330, r.width - 32);
            return mobile || isPhone(r.width)
                ? { left: r.left + (r.width - w) / 2, top: r.top + 150, width: w }
                : { left: r.left + r.width / 2 + 96, top: r.top + r.height / 2 - 96, width: w };
        });
        document.body.appendChild(this.el);
    }

    show(up: boolean): void {
        this.el.classList.toggle('gone', !up);
    }
}
