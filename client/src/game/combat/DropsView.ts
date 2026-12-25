import { Graphics, Text, TextStyle, type Container } from 'pixi.js';
import { DROP_BLINK_TICKS, DROP_POINTS, DropKind, KILL_POINTS, TELEGRAPH_TICKS, type Drop, type ShipState } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import type { Session } from '../../net/Session';
import { FONT } from '../font';
import { PALETTE } from '../hud/palette';
import { COLORS, LABEL, LABEL_DY, LABEL_RANGE, drawDropIcon } from './DropIcon';

/** A drop that opens emerges over this many ticks (0.4 s): it takes the place of an explosion or a breaking rock, so it must not pop. */
const GROW_TICKS = 12;
/** The name under a drop. */
const LABEL_STYLE = new TextStyle({ fontFamily: FONT, fontSize: 12, fill: 0xffffff, align: 'center', letterSpacing: 1, stroke: { color: 0x000000, width: 3 } });

/** Where a ship is drawn right now, for the pickup flight to land on. */
interface Own { x: number; y: number; alive: boolean }

/** A taken drop flying to the ship that took it. */
interface Flight {
    drop: Drop;
    ship: number;
    /** The tick it was taken on: the flight takes TELEGRAPH_TICKS from there. */
    tick: number;
}

/** What we own, as a note needs to tell what just changed. */
interface Gear { lasers: number; thrusters: number; bubble: boolean; missile: boolean; score: number }

function gearOf(s: ShipState): Gear {
    return { lasers: s.lasers, thrusters: s.thrusters, bubble: s.bubble, missile: s.missile, score: s.score };
}

/**
 * Drops on screen (#77): the ones lying about, the one that was just taken flying into the ship
 * that took it, and the short note when it lands on ours ("Laser x2", "+100").
 *
 * Everything is drawn at the tick of what it belongs to, the same rule as the rest: a drop on the
 * ground and a flight to our own ship at the predicted tick (which is the tick the server decides our
 * claim on, so a drop is drawn exactly as long as it can be taken), a flight to another ship at the
 * interp tick, where that ship is drawn. A flight takes TELEGRAPH_TICKS (the upgrade lands as it ends).
 * What the drop is made of lives in DropIcon.ts.
 *
 * The note is read off our predicted ship, not off the flight: it appears on the frame the loadout
 * (or the score, by a drop's worth) changes, which is the tick the effect lands on.
 */
/**
 * The note for a jump in our score between two frames, if it is a drop's points: a Points drop and a
 * spare upgrade are both DROP_POINTS. The jump also holds the point or two alive time scored in the
 * same frames (one every three ticks), so the note names the drop's worth, not the jump (#80: it read
 * +101). A kill's 250 is the HUD's own note.
 */
export function pointsNote(gain: number): string | undefined {
    if (gain < DROP_POINTS || gain >= KILL_POINTS) return undefined;
    return `+${Math.floor(gain / DROP_POINTS) * DROP_POINTS}`;
}

export class DropsView {
    private readonly g = new Graphics();
    private readonly flights: Flight[] = [];
    /** The words said lately, for scripts. */
    private readonly noted: string[] = [];
    private readonly labels = new Map<number, Text>();
    private gear: Gear | undefined;
    /** What the last frame showed, for scripts (window.__stroids). */
    shown: { drops: Array<{ id: number; kind: number; blinking: boolean }>; flights: number; notes: string[] } = { drops: [], flights: 0, notes: [] };

    /** `addNote` puts a pickup word in the HUD's feedback slot (see `note`). */
    constructor(private readonly camera: Container, private readonly addNote: (text: string, color: number, nowMs: number) => void) {
        camera.addChild(this.g);
    }

    /** Nothing to show (between sessions). */
    clear(): void {
        this.g.clear();
        this.flights.length = 0;
        this.noted.length = 0;
        for (const t of this.labels.values()) t.destroy();
        this.labels.clear();
        this.gear = undefined;
        this.shown = { drops: [], flights: 0, notes: [] };
    }

    /**
     * Draw one frame. `tick` is the predicted tick (fractional) and `interpTick` where other ships are
     * drawn; `you` is our own id. `nowMs` is for the pulse and the notes.
     */
    draw(session: Session, own: Own, you: number, interp: Interpolator, tick: number, interpTick: number, nowMs: number): void {
        const g = this.g;
        g.clear();
        session.takeTaken((t) => this.flights.push({ drop: t.drop, ship: t.ship, tick: t.tick }));

        const seen: typeof this.shown.drops = [];
        const labelled = new Set<number>();
        for (const d of session.drops.values()) {
            if (tick < d.openTick || tick >= d.expiryTick) continue;
            // The last 5 s blink.
            const blinking = tick >= d.expiryTick - DROP_BLINK_TICKS;
            const on = !blinking || Math.floor(nowMs / 160) % 2 === 0;
            // Just opened: it emerges over GROW_TICKS, fading and growing in, as the blast of a kill fades.
            const grow = Math.min(1, (tick - d.openTick + 1) / GROW_TICKS);
            if (on) {
                drawDropIcon(g, d.kind, d.x, d.y, grow, 1);
                if (Math.hypot(d.x - own.x, d.y - own.y) < LABEL_RANGE) {
                    labelled.add(d.id);
                    this.label(d.id, d.kind, d.x, d.y);
                }
            }
            seen.push({ id: d.id, kind: d.kind, blinking });
        }

        for (const [id, t] of this.labels) {
            if (labelled.has(id)) continue;
            t.destroy();
            this.labels.delete(id);
        }

        for (let i = this.flights.length - 1; i >= 0; i--) {
            const f = this.flights[i];
            const mine = f.ship === you;
            const when = mine ? tick : interpTick;
            const u = (when - f.tick) / TELEGRAPH_TICKS;
            const target = mine ? own : interp.get(f.ship)?.pose;
            const gone = !target || (mine && !own.alive && u >= 0.5);
            if (u >= 1 || gone) {
                this.flights.splice(i, 1);
                continue;
            }
            // Until the ship that took it is drawn at that tick the drop is still where it lay.
            const k = Math.max(0, u);
            const ease = k * k * (3 - 2 * k);
            const x = f.drop.x + (target!.x - f.drop.x) * ease;
            const y = f.drop.y + (target!.y - f.drop.y) * ease;
            drawDropIcon(g, f.drop.kind, x, y, 1, 1 - 0.3 * ease, 1 - 0.55 * ease);
        }

        this.noteChanges(session.predictor.state, own, nowMs);
        this.shown = { drops: seen, flights: this.flights.length, notes: [...this.noted] };
    }

    /** The name under drop `id`, made when the ship comes near and moved with the drop. */
    private label(id: number, kind: DropKind, x: number, y: number): void {
        let t = this.labels.get(id);
        if (!t) {
            t = new Text({ text: LABEL[kind], style: LABEL_STYLE });
            t.anchor.set(0.5, 0);
            t.tint = COLORS[kind];
            this.camera.addChild(t);
            this.labels.set(id, t);
        }
        // Its words kept on screen for a drop at the edge (by up to half their width: a drop off screen has none).
        const k = this.camera.worldTransform.a, at = this.camera.toGlobal({ x, y }), half = (t.width * k) / 2, W = globalThis.innerWidth ?? Infinity;
        const dx = Math.max(-half, Math.min(half, Math.max(half + 4, Math.min(W - half - 4, at.x)) - at.x));
        t.position.set(x + dx / k, y + LABEL_DY - 6);
    }

    /** A note for what just landed on our own ship: an upgrade (read off the loadout) or a drop's worth of points. */
    private noteChanges(s: ShipState, own: Own, nowMs: number): void {
        const was = this.gear;
        const now = gearOf(s);
        this.gear = now;
        if (!was || !s.alive || !own.alive) return;
        if (now.lasers > was.lasers) this.note(`LASER x${now.lasers}`, PALETTE.green, nowMs);
        else if (now.thrusters > was.thrusters) this.note(`THRUSTERS x${now.thrusters}`, PALETTE.green, nowMs);
        else if (now.bubble && !was.bubble) this.note('SHIELD', PALETTE.blue, nowMs);
        else if (now.missile && !was.missile) this.note('MISSILE', PALETTE.green, nowMs);
        else {
            const text = pointsNote(now.score - was.score);
            if (text) this.note(text, PALETTE.green, nowMs);
        }
    }

    /** The one place a pickup word goes: the HUD's feedback slot above our ship (#89), where MISS and KILL +250 go too. */
    private note(text: string, color: number, nowMs: number): void {
        this.addNote(text, color, nowMs);
        this.noted.push(text);
        if (this.noted.length > 4) this.noted.shift();
    }
}
