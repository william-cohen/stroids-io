import type { InputBits } from '@stroids/shared';
import { FONT, SCORE_Y, SIZE } from '../game/font';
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
    const state = new HowtoState(storage(), (up) => card.show(up));
    card.onClose = () => state.dismiss();
    const toggle = () => state.toggle();
    reopenButton(ctx, toggle);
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

/** The "?" that brings the card back: top right, on the score row, under the ping. */
function reopenButton(ctx: HowtoContext, toggle: () => void): void {
    const b = document.createElement('button');
    b.className = 'howto-reopen';
    b.textContent = '?';
    b.title = 'How to play (?)';
    b.setAttribute('aria-label', 'How to play');
    b.style.fontFamily = `"${FONT}", monospace`;
    b.style.fontSize = `${SIZE.score}px`;
    place(b, ctx.canvas, (r) => ({ left: r.right - r.width / 16 - 32, top: r.top + SCORE_Y - 4 }));
    b.addEventListener('click', (e) => {
        e.stopPropagation();
        toggle();
        // Keep the keyboard with the game: a focused button would also answer Space and Enter.
        b.blur();
    });
    document.body.appendChild(b);
}

const kbd = (k: string) => `<kbd>${k}</kbd>`;
/** Arrow keys drawn as pixel arrows: VT323's Latin subset has no ← ↑ →. */
const ARROWS = {
    up: 'M4 0h2v1h1v1h1v1h1v1H6v6H4V4H1V3h1V2h1V1h1z',
    left: 'M0 4h1V3h1V2h1V1h1v3h6v2H4v3H3V8H2V7H1V6H0z',
    right: 'M10 4H9V3H8V2H7V1H6v3H0v2h6v3h1V8h1V7h1V6h1z',
};
const arrow = (d: keyof typeof ARROWS) =>
    `<kbd class="arw" aria-label="${d} arrow"><svg viewBox="0 0 10 10" width="0.9em" height="0.9em" shape-rendering="crispEdges"><path fill="currentColor" d="${ARROWS[d]}"/></svg></kbd>`;

/** Below this canvas width (CSS px) the card goes under the ship, as on a phone. */
const NARROW = 700;

class ShipCard {
    private readonly el = document.createElement('div');
    onClose: () => void = () => {};

    constructor({ canvas, mobile }: HowtoContext) {
        const controls = mobile
            ? `<div class="line"><b>hold ^</b> thrust</div><div class="line"><b>hold &lt; &gt;</b> turn</div><div class="line"><b>FIRE</b> once locked</div>`
            : `<div class="line">${kbd('W')} or ${arrow('up')} thrust</div><div class="line">${kbd('A')}${kbd('D')} or ${arrow('left')}${arrow('right')} turn</div><div class="line">${kbd('Q')} fire once locked</div>`;
        this.el.className = 'howto-b';
        this.el.setAttribute('role', 'note');
        this.el.style.fontFamily = `"${FONT}", monospace`;
        this.el.style.fontSize = `${SIZE.score}px`;
        this.el.innerHTML = `
            ${controls}
            <div class="rule">Rocks kill. Stay alive and your score climbs; top score leads.</div>
            <div class="go">thrust and you're off <span class="arrow">&gt;</span></div>
            <button class="x" aria-label="Close">x</button>`;
        const x = this.el.querySelector('.x') as HTMLButtonElement;
        x.addEventListener('click', () => {
            this.onClose();
            x.blur();
        });
        // Beside the ship (the camera keeps it at the canvas's centre); under it on a phone, or
        // in any window too narrow to fit the card to its right.
        place(this.el, canvas, (r) => {
            const below = mobile || r.width < NARROW;
            this.el.classList.toggle('below', below);
            this.el.classList.toggle('beside', !below);
            const w = Math.min(300, r.width - 32);
            return below
                ? { left: r.left + r.width / 2 - w / 2, top: r.top + r.height / 2 + 56, width: w }
                : { left: r.left + r.width / 2 + 56, top: r.top + r.height / 2 - 62, width: 270 };
        });
        document.body.appendChild(this.el);
    }

    show(up: boolean): void {
        this.el.classList.toggle('gone', !up);
    }
}
