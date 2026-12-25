import { Graphics, Text, TextStyle, type Container } from 'pixi.js';
import { DROP_BLINK_TICKS, DropKind, KILL_POINTS, TELEGRAPH_TICKS, type Drop, type ShipState } from '@stroids/shared';
import type { Interpolator } from '../../interp/Interpolator';
import type { Session } from '../../net/Session';
import { FONT, SIZE } from '../font';
import { COLORS, ICON_R, LABEL, LABEL_DY, LABEL_RANGE, drawDropIcon } from './DropIcon';

/** A drop that opens emerges over this many ticks (0.4 s): it takes the place of an explosion or a breaking rock, so it must not pop. */
const GROW_TICKS = 12;
/** How long a pickup note rises and fades (ms). */
const NOTE_MS = 1400;
const NOTE_RISE = 46;
/** The name under a drop: Share Tech Mono once the HUD brings it, the game's own font until then. */
const LABEL_STYLE = new TextStyle({ fontFamily: ['Share Tech Mono', FONT], fontSize: 12, fill: 0xffffff, align: 'center', letterSpacing: 1, stroke: { color: 0x000000, width: 3 } });
const NOTE_STYLE = new TextStyle({ fontFamily: FONT, fontSize: SIZE.leader, fill: 0xffffff, align: 'center', stroke: { color: 0x000000, width: 3 } });

/** Where a ship is drawn right now, for the pickup flight to land on. */
interface Own { x: number; y: number; alive: boolean }

/** A taken drop flying to the ship that took it. */
interface Flight {
    drop: Drop;
    ship: number;
    /** The tick it was taken on: the flight takes TELEGRAPH_TICKS from there. */
    tick: number;
}

interface Note { text: Text; at: number; x: number; y: number }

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
export class DropsView {
    private readonly g = new Graphics();
    private readonly flights: Flight[] = [];
    private readonly notes: Note[] = [];
    private readonly labels = new Map<number, Text>();
    private gear: Gear | undefined;
    /** What the last frame showed, for scripts (window.__stroids). */
    shown: { drops: Array<{ id: number; kind: number; blinking: boolean }>; flights: number; notes: string[] } = { drops: [], flights: 0, notes: [] };

    constructor(private readonly camera: Container) {
        camera.addChild(this.g);
    }

    /** Nothing to show (between sessions). */
    clear(): void {
        this.g.clear();
        this.flights.length = 0;
        for (const n of this.notes) n.text.destroy();
        this.notes.length = 0;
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
        this.drawNotes(nowMs);
        this.shown = { drops: seen, flights: this.flights.length, notes: this.notes.map((n) => n.text.text) };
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
        t.position.set(x, y + LABEL_DY - 6);
    }

    /** A note for what just landed on our own ship: an upgrade (read off the loadout) or a drop's worth of points. */
    private noteChanges(s: ShipState, own: Own, nowMs: number): void {
        const was = this.gear;
        const now = gearOf(s);
        this.gear = now;
        if (!was || !s.alive || !own.alive) return;
        if (now.lasers > was.lasers) this.note(`Laser x${now.lasers}`, COLORS[DropKind.Laser], own, nowMs);
        else if (now.thrusters > was.thrusters) this.note(`Thrusters x${now.thrusters}`, COLORS[DropKind.Thrusters], own, nowMs);
        else if (now.bubble && !was.bubble) this.note('Shield', COLORS[DropKind.Shield], own, nowMs);
        else if (now.missile && !was.missile) this.note('Missile', COLORS[DropKind.Missile], own, nowMs);
        else if (now.score - was.score >= 50) {
            // Alive time scores a point every three ticks, so a jump this size is something landing.
            const gain = now.score - was.score;
            this.note(gain >= KILL_POINTS ? `Kill +${gain}` : `+${gain}`, COLORS[DropKind.Points], own, nowMs);
        }
    }

    private note(text: string, color: number, own: Own, nowMs: number): void {
        const t = new Text({ text, style: NOTE_STYLE });
        t.anchor.set(0.5, 1);
        t.tint = color;
        this.camera.addChild(t);
        this.notes.push({ text: t, at: nowMs, x: own.x, y: own.y - ICON_R - 12 });
    }

    private drawNotes(nowMs: number): void {
        for (let i = this.notes.length - 1; i >= 0; i--) {
            const n = this.notes[i];
            const u = (nowMs - n.at) / NOTE_MS;
            if (u >= 1) {
                n.text.destroy();
                this.notes.splice(i, 1);
                continue;
            }
            n.text.position.set(n.x, n.y - NOTE_RISE * u);
            n.text.alpha = u < 0.6 ? 1 : 1 - (u - 0.6) / 0.4;
        }
    }
}
