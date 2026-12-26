import { Container } from 'pixi.js';
import type { HudDeath, HudNote, HudShip, HudState, HudTopRow } from './HudState';
import { Label, Line, Shape, TAU, arc, clamp, easeOut, fmt, measureText, namePieces, ring, sat } from './draw';
import { KEY_DROP, M, circleInRect, cornerRect, isPhone, renameKey, safe, top3Rect } from './layout';
import { PALETTE as P } from './palette';

/**
 * The top 3, top right, small and dim (#98): rank, name (shrinking to fit) and score, you as YOU in
 * green, and your own row under them if you are outside. On a phone, one line: the leader. Inside
 * a notch's safe area.
 */
export class Top3 {
    private readonly parent = new Container();
    private readonly rows: Array<{ rank: Label; name: Line; score: Label }> = [];
    private readonly lead: Line;
    /** One digit's width at the row size, measured once the font is in. */
    private digit = 0;

    constructor(parent: Container) {
        parent.addChild(this.parent);
        this.lead = new Line(this.parent, 0);
    }

    /** `fade` dims the desktop rows (something you are fighting is behind them). */
    draw(top: readonly HudTopRow[], w: number, fade = 1): void {
        this.parent.alpha = isPhone(w) ? 1 : fade;
        if (isPhone(w)) {
            for (const r of this.rows) this.hideRow(r);
            const first = top[0];
            if (!first) return this.lead.hide();
            const r = Math.max(14, safe.right), t = Math.max(14, safe.top), key = renameKey(w);
            // The rename key has the corner: the leader is left of it.
            this.lead.set(first.you ? [['YOU LEAD', P.mine]] : [['1  ', P.dim], ...namePieces(first.name, P.dim), ['  ' + fmt(first.score), P.dim]],
                { size: 13, ax: 1, ls: 0.5, maxW: w - r - 14 - 150 - (w - r - key.x) }, key.x - 10, t + 2);
            return;
        }
        this.lead.hide();
        const x = w - Math.max(M, safe.right), y0 = Math.max(M, safe.top) - 4 + KEY_DROP;
        while (this.rows.length < top.length) {
            // The rank is right-aligned on a one-digit rank's end, so 12 keeps the gap 1 has to the name.
            this.rows.push({ rank: new Label(this.parent, 1, 0), name: new Line(this.parent), score: new Label(this.parent, 1, 0) });
        }
        for (let i = 0; i < this.rows.length; i++) {
            const r = this.rows[i], row = top[i];
            if (!row) {
                this.hideRow(r);
                continue;
            }
            // Your own row from outside the three sits a little apart.
            const y = y0 + i * 18 + (row.rank > 3 ? 4 : 0), c = row.you ? P.mine : P.dim;
            r.rank.set(String(row.rank), { size: 13, fill: row.you ? P.mine : P.dim }, x - 192 + (this.digit ||= measureText('0', 13, 0)), y);
            r.name.set(row.you ? [['YOU', c]] : namePieces(row.name, c), { size: 13, ls: 1, maxW: 130 }, x - 168, y);
            r.score.set(fmt(row.score), { size: 13, fill: c }, x - 2, y);
        }
    }

    private hideRow(r: { rank: Label; name: Line; score: Label }): void {
        r.rank.hide();
        r.name.hide();
        r.score.hide();
    }
}

/**
 * Names under other ships, dim, fading from 100% to 45% between 450 and 700 units away; the ship you
 * have locked keeps its tag (the reticle has no name). None for a ship off screen (it may get a pointer).
 */
export class Tags {
    private readonly tags = new Map<number, { line: Line; seen: boolean }>();

    constructor(private readonly parent: Container) {}

    /** `pointed`: the ships an edge pointer stands for this frame, which carries their name already. */
    draw(ships: readonly HudShip[], me: { x: number; y: number; alive: boolean }, attackers: ReadonlySet<number>, toScreen: (x: number, y: number) => { x: number; y: number }, w: number, h: number, pointed: ReadonlyMap<number, unknown> = new Map()): void {
        for (const t of this.tags.values()) t.seen = false;
        for (const sh of ships) {
            if (pointed.has(sh.id)) continue;
            const at = toScreen(sh.x, sh.y);
            if (at.x < -30 || at.x > w + 30 || at.y < -30 || at.y > h + 30) continue;
            if (!me.alive && underDeath(at.x, at.y + 34, w, h)) continue;
            let t = this.tags.get(sh.id);
            if (!t) {
                t = { line: new Line(this.parent), seen: true };
                this.tags.set(sh.id, t);
            }
            t.seen = true;
            const d = Math.hypot(sh.x - me.x, sh.y - me.y), a = 1 - 0.55 * sat((d - 450) / 250);
            const dy = attackers.has(sh.id) ? 64 : sh.bubble ? 46 : 34, tx = clamp(at.x, 72, w - 72);
            // Under the top 3 or the corner block, a tag would read as one of their rows: it steps back.
            const under = !isPhone(w) && (circleInRect(top3Rect(w), tx, at.y + dy, 8) || circleInRect(cornerRect(h), tx, at.y + dy, 8));
            t.line.set(namePieces(sh.name, P.dim), { size: 13, ax: 0.5, ls: 0.5, st: 3, a: under ? a * 0.3 : a }, tx, at.y + dy);
        }
        for (const [id, t] of this.tags) {
            if (t.seen) continue;
            t.line.destroy();
            this.tags.delete(id);
        }
    }
}

/** How long a note takes to fade. */
const NOTE_S = 0.8;

/**
 * The feedback slot, 84 px above your own ship: one word for each bolt you fired (MISS,
 * BLOCKED, KILL +250) and what the bubble and drops add, rising 8 px as it fades. A fixed place,
 * so it never lands on the target's own text. Newer notes stack above older ones.
 */
export class Notes {
    private readonly labels: Label[] = [];

    constructor(private readonly parent: Container) {}

    draw(notes: readonly HudNote[], me: { x: number; y: number } | undefined, nowMs: number): void {
        let slot = 0;
        for (let i = notes.length - 1, j = 0; i >= 0; i--) {
            const n = notes[i], u = (nowMs - n.atMs) / 1000 / NOTE_S;
            if (!me || u >= 1 || u < 0) continue;
            if (!this.labels[j]) this.labels[j] = new Label(this.parent, 0.5, 0.5);
            this.labels[j].set(n.text, { size: 14, fill: n.color, ls: 1, st: 3 }, me.x, me.y - 84 - 8 * easeOut(u) - 18 * slot, 1 - u * u);
            slot++;
            j++;
        }
        for (let j = slot; j < this.labels.length; j++) this.labels[j].hide();
    }

    /** What the slot says now, for scripts. */
    get shown(): string[] {
        return this.labels.filter((l) => l.t.visible).map((l) => l.t.text);
    }
}

/**
 * Dead: a white ring filling over the respawn wait at the centre, what did it in red, and
 * `back in 2.2 s`.
 */
export class Death {
    private readonly ring: Shape;
    private readonly what: Line;
    private readonly who: Line;
    private readonly back: Label;

    constructor(parent: Container) {
        this.ring = new Shape(parent);
        this.what = new Line(parent, 0.5);
        this.who = new Line(parent, 0.5);
        this.back = new Label(parent, 0.5, 0.5);
    }

    draw(s: HudState): void {
        const { me, width: w, height: h } = s;
        if (me.alive) return this.hide();
        const ph = isPhone(w), cx = w / 2, cy = ph ? h / 2 - 20 : h / 2, r = ph ? 40 : 44;
        const f = sat(1 - me.respawnLeft / me.respawnTotal), q = Math.round(f * 120) / 120;
        this.ring.draw(`${q}|${r}`, (g) => {
            ring(g, 0, 0, r, 1.5, P.white, 0.25);
            arc(g, 0, 0, r, -Math.PI / 2, -Math.PI / 2 + TAU * q, 3, P.white, 0.9);
        }).position.set(cx, cy);
        const d: HudDeath = me.death ?? { cause: 'rock', killer: '' };
        const left = `back in ${Math.max(0, me.respawnLeft).toFixed(1)} s`;
        if (!ph) {
            const pieces = !d.killer ? [[headline(d), P.danger] as [string, number]]
                : [[d.cause === 'missile' ? 'MISSILE FROM ' : 'SHOT DOWN BY ', P.danger] as [string, number], ...namePieces(d.killer, P.danger)];
            this.what.set(pieces, { size: 28, ax: 0.5, ls: 2, st: 5, maxW: w - 32 }, cx, cy + 106);
            this.who.hide();
            this.back.set(left, { size: 17, fill: P.white, ls: 1, st: 4 }, cx, cy + 138, 0.9);
            return;
        }
        this.what.set([[d.killer ? (d.cause === 'missile' ? 'MISSILE FROM' : 'SHOT DOWN BY') : headline(d), P.danger]], { size: 24, ax: 0.5, ls: 2, st: 5 }, cx, cy + 92);
        if (d.killer) this.who.set(namePieces(d.killer, P.white), { size: 20, ax: 0.5, st: 4, maxW: w - 32 }, cx, cy + 120);
        else this.who.hide();
        this.back.set(left, { size: 16, fill: P.dim, st: 4 }, cx, cy + 148);
    }

    private hide(): void {
        this.ring.hide();
        this.what.hide();
        this.who.hide();
        this.back.hide();
    }
}

/** What killed you, said without a name: a rock, or a killer we have no name for (gone, or never seen). */
function headline(d: HudDeath): string {
    return d.cause === 'rock' ? 'YOU HIT A ROCK' : d.cause === 'missile' ? 'HIT BY A MISSILE' : 'SHOT DOWN';
}

/** Whether a name tag at (x, y) would sit on the death screen's ring or words (a killer's tag beside their own name). */
function underDeath(x: number, y: number, w: number, h: number): boolean {
    const ph = isPhone(w), cx = w / 2, cy = ph ? h / 2 - 20 : h / 2;
    return Math.abs(x - cx) < (ph ? w / 2 : 300) && y > cy - 60 && y < cy + (ph ? 170 : 160);
}
