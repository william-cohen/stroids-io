import { BUBBLE_RECHARGE_TICKS, LOCK_TICKS, MISSILE_LOCK_TICKS, TICK_RATE, type InputBits } from '@stroids/shared';
import { FONT } from '../game/font';
import { KEY_DROP, isPhone, renameKey, safe } from '../game/hud/layout';
import { HowtoState } from './state';
import { safeStorage } from '../name/store';
import './howto.css';

/**
 * The first-time "how to play" card: a small DOM card beside your ship (below it on a phone),
 * with a tail pointing at the ship. Turning leaves it up; the first thrust, the × or `?` sends
 * it away, and `?` or the "?" button brings it back. It is shown on the first visit only.
 */
/** The corner's signs (#100), the drops' own glyphs: the shield in blue, the thrusters' chevrons in green. */
const SIGN = 'class="sign" width="14" height="16" viewBox="-10 -10 20 20" aria-hidden="true"';
const SHIELD_SIGN = `<svg ${SIGN}><path d="M-7-8H7V-1L0 9-7-1Z M0-8V6" fill="none" stroke="#5ab4ff" stroke-width="2" stroke-linejoin="round"/></svg>`;
const THRUST_SIGN = `<svg ${SIGN}><path d="M-7-2 0-9 7-2 M-7 4 0-3 7 4 M-7 10 0 3 7 10" fill="none" stroke="#9ee6b4" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;

export interface Howto {
    /** Call every frame with what the player holds. */
    frame(bits: InputBits): void;
    /** Out of the way while another card (rename, #109) is up; back, if it was up, when that one goes. */
    hush(on: boolean): void;
    /** Where the card is on the page while it shows. */
    box(): DOMRect | undefined;
}

export interface HowtoContext {
    canvas: HTMLCanvasElement;
    mobile: boolean;
}

export function makeHowto(ctx: HowtoContext): Howto {
    const card = new ShipCard(ctx);
    let button: HTMLButtonElement | undefined;
    let hushed = false;
    const state = new HowtoState(safeStorage(), (up) => {
        card.show(up && !hushed);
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
    return {
        frame: (bits) => state.observe(bits),
        hush: (on) => {
            hushed = on;
            card.show(state.up && !hushed);
        },
        box: () => card.box(),
    };
}

/** Keep a fixed element placed relative to the canvas's box. */
export function place(el: HTMLElement, canvas: HTMLCanvasElement, at: (r: DOMRect) => { left: number; top: number; width?: number }): void {
    const apply = () => {
        const p = at(canvas.getBoundingClientRect());
        el.style.left = `${p.left}px`;
        el.style.top = `${p.top}px`;
        if (p.width !== undefined) el.style.width = `${p.width}px`;
    };
    apply();
    window.addEventListener('resize', apply);
}

/** The "?" that brings the card back: bottom right on a desktop, top right under the leader (or the top 3) on a phone. */
function reopenButton(ctx: HowtoContext, toggle: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'howto-reopen';
    b.textContent = '?';
    b.title = 'How to play (?)';
    b.setAttribute('aria-label', 'How to play');
    b.style.fontFamily = `"${FONT}", monospace`;
    // A phone on its side has its buttons along the foot: the "?" goes up the right edge, under the top 3.
    // The rename key (#109) has the corner: the "?" sits under it.
    place(b, ctx.canvas, (r) => (isPhone(r.width) ? { left: r.right - Math.max(14, safe.right) - 26, top: r.top + renameKey(r.width).y + KEY_DROP }
        : ctx.mobile ? { left: r.right - Math.max(24, safe.right) - 26, top: r.top + Math.max(24, safe.top) + 76 + KEY_DROP } : { left: r.right - 50, top: r.bottom - 50 }));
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
        // The times from the rules themselves, so the card follows them.
        const s = (ticks: number) => `${+(ticks / TICK_RATE).toFixed(1)} s`;
        const controls = mobile
            ? line(kbd('^'), 'hold to thrust') + line(kbd('&lt;') + kbd('&gt;'), 'hold to turn')
                + line(kbd('LASER'), `fire, once locked ${s(LOCK_TICKS)}`) + line(kbd('MISSILE'), `if you have one, once locked ${s(MISSILE_LOCK_TICKS)}: it homes`)
            : line(kbd('W') + arrow('up'), 'thrust') + line(kbd('A') + kbd('D'), 'turn')
                + line(kbd('Q'), `fire the laser, once locked ${s(LOCK_TICKS)}`) + line(kbd('E'), `a missile, if you have one, once locked ${s(MISSILE_LOCK_TICKS)}: it homes`);
        this.el.className = 'howto-b';
        this.el.setAttribute('role', 'note');
        this.el.style.fontFamily = `"${FONT}", monospace`;
        this.el.innerHTML = `
            <div class="title">HOW TO PLAY</div>
            ${controls}
            <div class="rule">Point your nose at a ship and hold it in the dotted cone: the lock charges your weapons, and each shot starts it again. ${mobile ? 'READY on the button means' : 'READY, and <span class="mine">Q</span> over the target, mean'} a shot will go.</div>
            <div class="rule">One hit kills, rocks too. Dying loses your upgrades. <span class="danger">Red</span> is aimed at you.</div>
            <div class="rule">Shoot a <span class="mine">glowing rock with a ring</span> and fly into its drop: more bolts, a <span class="shield">shield</span> (it stops a bolt or a small rock, then is back ${s(BUBBLE_RECHARGE_TICKS)} later), speed, missiles. Your ${SHIELD_SIGN} shield and ${THRUST_SIGN} speed show by your score.</div>
            <div class="go">thrust and you're off <span class="arrow">&gt;</span></div>
            <button class="x" aria-label="Close">x</button>`;
        const x = this.el.querySelector('.x') as HTMLButtonElement;
        x.addEventListener('click', () => {
            this.onClose();
            x.blur();
        });
        // Up and to the right of the ship (the camera keeps it at the canvas's centre); on a phone,
        // or in any window too narrow for that, centred near the top. A phone on its side has it right
        // of the ship, from the top, clear of the buttons and the "?". Never taller than the room left: it scrolls.
        place(this.el, canvas, (r) => {
            const w = Math.min(330, r.width - 32), side = mobile && !isPhone(r.width);
            // On its side the card stops short of the "?" up the right edge.
            const sl = r.left + r.width / 2 + 50, sw = Math.min(w, r.right - Math.max(24, safe.right) - 26 - 12 - sl);
            const p = side ? { left: sl, top: r.top + Math.max(14, safe.top), width: sw }
                : mobile || isPhone(r.width) ? { left: r.left + (r.width - w) / 2, top: r.top + Math.max(150, safe.top + 40), width: w }
                    : { left: r.left + r.width / 2 + 96, top: r.top + Math.max(14, Math.min(r.height / 2 - 96, r.height - 14 - this.el.offsetHeight)), width: w };
            // Touch buttons take the foot of a phone: 14 px, the movement row (62), 8 and the weapons (54).
            const foot = mobile ? Math.max(14, safe.bottom) + 62 + 8 + 54 + 8 : 14;
            this.el.style.maxHeight = `${Math.max(120, r.bottom - foot - p.top)}px`;
            return p;
        });
        document.body.appendChild(this.el);
    }

    show(up: boolean): void {
        this.el.classList.toggle('gone', !up);
    }

    box(): DOMRect | undefined {
        return this.el.classList.contains('gone') ? undefined : this.el.getBoundingClientRect();
    }
}
