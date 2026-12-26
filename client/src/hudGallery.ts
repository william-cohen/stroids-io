/**
 * Dev only (`/hud.html`, not in the build): the real HUD drawn from preset HudStates, one per
 * state in the design (#98's Quiet), for side-by-side checks and screenshots. No server.
 *
 *   /hud.html?preset=armed&w=1216&h=684&at=1200
 *
 * `preset` picks the state, `w`/`h` the canvas (CSS px; below 700 wide is the phone layout),
 * `at` freezes the clock that many ms into the preset (else it runs), `touch=1` the phone buttons.
 * `?list` prints the preset names.
 */
import './style.css';
import { Application, Assets, Container, Graphics, Sprite, Text, TextStyle, type Spritesheet } from 'pixi.js';
import { DropKind } from '@stroids/shared';
import { drawDropIcon, LABEL as DROP_LABEL } from './game/combat/DropIcon';
import { bubblePhase, drawHex } from './game/combat/Bubble';
import { drawHead } from './game/combat/BoltView';
import { drawDart, drawTrail } from './game/combat/MissileView';
import { FONT } from './game/font';
import { safe } from './game/hud/layout';
import { BUBBLE_RECHARGE_TICKS, LOCK_TICKS, MISSILE_LOCK_TICKS, TICK_RATE } from '@stroids/shared';
import { fontReady } from './game/font';
import { Hud } from './game/hud/Hud';
import { addNote, emptyHud, type HudShip, type HudState } from './game/hud/HudState';
import { PALETTE } from './game/hud/palette';
import { isPhone } from './game/hud/layout';
import { SPECIAL_LIT, specialRock } from './game/AsteroidField';
import MobileControls from './game/controls/MobileControls';

const Q = new URLSearchParams(location.search);
const W = +(Q.get('w') ?? 1216), H = +(Q.get('h') ?? 684);
const AT = Q.has('at') ? +Q.get('at')! : undefined;
/** A pretend notch: `safe=l,t,r,b` in CSS px, as a phone's safe-area insets. */
if (Q.has('safe')) [safe.left, safe.top, safe.right, safe.bottom] = Q.get('safe')!.split(',').map(Number);
const LOCK_S = LOCK_TICKS / TICK_RATE, MISSILE_S = MISSILE_LOCK_TICKS / TICK_RATE;

interface Scene {
    /** Other ships: world position (your ship is at 0, 0) and heading in radians. */
    ships: Array<HudShip & { angle: number }>;
    /** Rocks: world position, size 1 to 3, special. */
    rocks: Array<{ x: number; y: number; k: 1 | 2 | 3; special?: boolean }>;
    state: (s: HudState, t: number) => void;
    /** The world's own effects (drops, bubbles, bolts, missiles), drawn in world units at scale `k`; returns the drops' names. */
    fx?: (g: Graphics, nowMs: number, k: number) => Array<{ text: string; x: number; y: number }>;
    /** Keep the world distances on a phone too (else a phone sees the scene at half the distance, as the design does). */
    far?: boolean;
}

const ROCKS: Scene['rocks'] = [{ x: -380, y: -230, k: 3 }, { x: 260, y: 40, k: 2 }, { x: -470, y: 160, k: 1 }, { x: -230, y: 250, k: 1, special: true }, { x: 120, y: 260, k: 2 }, { x: -150, y: -300, k: 1 }];
const vega = { id: 2, name: '[bot] Vega', x: 330, y: -110, bubble: false, angle: 2.6 };
const orion = { id: 3, name: '[bot] Orion', x: -310, y: 150, bubble: false, angle: -0.4 };
const atlas = { id: 4, name: '[bot] Atlas', x: 300, y: -60, bubble: false, angle: 2.8 };
const lyra = { id: 5, name: '[bot] Lyra', x: -330, y: 170, bubble: false, angle: 0.2 };
const top = (you: number) => [{ rank: 1, name: '[bot] Vega', score: 2310, you: false }, { rank: 2, name: 'YOU', score: you, you: true }, { rank: 3, name: '[bot] Lyra', score: 960, you: false }];
/** The angle from your ship to (x, y). */
const toward = (x: number, y: number) => Math.atan2(y, x);

/** Your lock on `sh`, held `p` × 2 s (1.5: 3 s, the missile's charge too). */
const lock = (s: HudState, sh: HudShip, p: number, hit: number) => {
    s.lock = { kind: 'ship', id: sh.id, x: sh.x, y: sh.y, name: sh.name, progress: Math.min(1, p), locked: p >= 1, inCone: true, hit };
    held = p * LOCK_S;
};
/** Seconds the preset's lock has been held, if `lock` set it (else it is the lock's progress). */
let held: number | undefined;

/** The weapons and the missile's arc from the preset's lock, as HudFeed has them (#111: the lock is the charge). */
function charge(s: HudState): void {
    const l = s.lock, h = l ? held ?? l.progress * LOCK_S : undefined;
    held = undefined;
    const set = (w: HudState['laser'], need: number, on: boolean) => {
        w.need = need;
        w.charge = on && h !== undefined ? Math.min(1, h / need) : 0;
        w.left = on && h !== undefined ? Math.max(0, need - h) : Infinity;
        w.ready = w.owned && w.left <= 0 && !!l?.inCone;
    };
    const ship = l?.kind === 'ship';
    if (l) l.missile = ship && s.missile.owned ? Math.max(0, Math.min(1, (h! - LOCK_S) / (MISSILE_S - LOCK_S))) : undefined;
    set(s.laser, LOCK_S, !!l);
    set(s.missile, MISSILE_S, ship);
}

/** The busy fight (#98): you lock Vega (bubbled), your bolt on its way; Orion has locked you and its missile is coming; a drop and a special rock near. */
const busyFx = (g: Graphics, nowMs: number, k: number) => {
    drawHex(g, 0, 0, { phase: 'up', progress: 1, back: 1 }, nowMs);
    drawHex(g, vega.x * k, vega.y * k, { phase: 'up', progress: 1, back: 1 }, nowMs);
    drawHead(g, { x: 0, y: 0 }, 190 * k, -63 * k, PALETTE.mine, 1);
    const mx = -150 * k, my = 70 * k, a = Math.atan2(-my, -mx), xs: number[] = [], ys: number[] = [];
    for (let i = 0; i < 20; i++) {
        xs.push(mx - Math.cos(a) * (19 - i) * 5 * k);
        ys.push(my - Math.sin(a) * (19 - i) * 5 * k);
    }
    drawTrail(g, { xs, ys, seen: 0 }, PALETTE.danger);
    drawDart(g, mx, my, a, PALETTE.danger);
    drawDropIcon(g, DropKind.Laser, 130 * k, 150 * k, 1, 1);
    return [{ text: DROP_LABEL[DropKind.Laser], x: 130 * k, y: 150 * k + 26 }];
};

/** A bubble that's up. */
const UP = { phase: 'up', progress: 1, back: 1 } as const;

const PRESETS: Record<string, Scene> = {
    /** The busy fight: a drop, both bubbles, a special rock, your bolt and a missile at you. */
    busy: {
        ships: [{ ...vega, bubble: true }, orion], rocks: [...ROCKS, { x: 60, y: 120, k: 1, special: true }],
        fx: busyFx,
        state: (s) => {
            s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.thrusters = 1; s.missile.owned = true; s.bubble = true;
            lock(s, { ...vega, bubble: true }, 1.5, 52);
            s.missileInbound = true;
            s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: 1, locked: true, since: 100 }];
        },
    },
    /** Locked on by Orion, nothing of yours going on. */
    lockedon: {
        ships: [orion, { ...lyra, x: 230, y: 230 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 0.4; s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: 1, locked: true, since: 100 }]; },
    },
    /** Your bubble down, refilling (BUBBLE_RECHARGE_TICKS), `at` ms into it. */
    bubble: {
        ships: [lyra], rocks: ROCKS,
        fx: (g, nowMs) => {
            const t = (AT ?? 0) / 1000 * 30;
            drawHex(g, 0, 0, bubblePhase({ bubble: true, bubbleReadyTick: BUBBLE_RECHARGE_TICKS + 1000 }, 1000 + t), nowMs);
            return [];
        },
        state: (s, t) => { s.me.angle = -0.5; s.bubble = true; s.bubbleLeft = Math.max(0, s.bubbleRecharge - t); },
    },
    /** The corner's signs (#100), calm: the shield up and two thrusters. */
    signs: { ships: [lyra], rocks: ROCKS, fx: (g, nowMs) => (drawHex(g, 0, 0, UP, nowMs), []), state: (s) => { s.me.angle = -0.5; s.me.score = 1240; s.bubble = true; s.thrusters = 2; } },
    /** In a fight, your bubble just taken (`at` ms after the hit): the shield sign dim, its bar filling; Orion locking you, you locking Vega. */
    shieldfight: {
        ships: [vega, orion], rocks: ROCKS,
        fx: (g, nowMs) => {
            const t = (AT ?? 0) / 1000 * 30;
            drawHex(g, 0, 0, bubblePhase({ bubble: true, bubbleReadyTick: BUBBLE_RECHARGE_TICKS + 1000 }, 1000 + t), nowMs);
            return [];
        },
        state: (s, t) => {
            s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.me.score = 860; s.thrusters = 1;
            s.bubble = true; s.bubbleLeft = Math.max(0, s.bubbleRecharge - t);
            lock(s, vega, 0.7, 80);
            s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: 0.6, locked: false, since: 100 }];
        },
    },
    /** Everything owned: three bolts, the missile, the shield, three thrusters; locked and ready. */
    loaded: {
        ships: [{ ...vega, bubble: true }, lyra], rocks: ROCKS,
        fx: (g, nowMs, k) => (drawHex(g, 0, 0, UP, nowMs), drawHex(g, vega.x * k, vega.y * k, UP, nowMs), []),
        state: (s) => {
            s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.me.score = 3720; s.laser.shots = 3; s.thrusters = 3; s.missile.owned = true; s.bubble = true;
            lock(s, { ...vega, bubble: true }, 1.5, 52);
        },
    },
    /** LOCKING: Q pressed 0.8 s into the lock (#111; it was CHARGING). */
    early: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s, t) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; lock(s, vega, 0.4, 80); if (t >= 0 && !s.notes.length) addNote(s, 'LOCKING 1.2', PALETTE.mid, s.nowMs); },
    },
    /** Flying, nothing near: the cone at rest. */
    idle: { ships: [lyra], rocks: ROCKS, state: (s) => { s.me.angle = -0.5; } },
    /** Something lockable in the cone. */
    candidate: { ships: [vega, lyra], rocks: ROCKS, state: (s) => { s.me.angle = toward(vega.x, vega.y) + 0.2; s.candidate = true; } },
    /** Your lock filling: loops over the 2 s, then holds locked (no launcher). */
    locking: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s, t) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; lock(s, vega, (t % (LOCK_S + 1)) / LOCK_S, 80); },
    },
    /** With a launcher (#111): the ring over 2 s, the laser READY, the missile's arc over the third second, both READY; then a shot and it starts again. */
    charge: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s, t) => {
            s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.missile.owned = true;
            lock(s, vega, (t % (MISSILE_S + 1)) / LOCK_S, 80);
        },
    },
    /** Locked 2.5 s with a launcher: the laser READY, the missile half charged. */
    laserready: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.missile.owned = true; lock(s, vega, 1.25, 80); },
    },
    /** Locked 3 s with a launcher: both READY, `Q  80%  E`. */
    bothready: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.missile.owned = true; lock(s, vega, 1.5, 80); },
    },
    /** Just fired (0.3 s ago): the lock used up, starting again on the same ship. */
    fired: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.missile.owned = true; lock(s, vega, 0.15, 80); },
    },
    /** Locked with the laser ready: `Q  52%` over the target, Q boxed in the corner. */
    armed: {
        ships: [{ ...vega, bubble: true }, lyra], rocks: ROCKS,
        fx: (g, nowMs, k) => (drawHex(g, 0, 0, UP, nowMs), drawHex(g, vega.x * k, vega.y * k, UP, nowMs), []),
        state: (s) => { s.me.angle = toward(vega.x, vega.y); s.candidate = true; s.laser.shots = 2; s.thrusters = 2; s.missile.owned = true; lock(s, vega, 1.5, 52); s.bubble = true; },
    },
    /** Locked on you by Orion while Atlas is still locking, and you are locking Atlas. */
    victim: {
        ships: [atlas, orion], rocks: ROCKS,
        state: (s) => {
            s.me.angle = toward(atlas.x, atlas.y); s.candidate = true; s.laser.shots = 2; s.missile.owned = true; s.thrusters = 2;
            lock(s, atlas, 0.6, 80);
            s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: 1, locked: true, since: 100 }, { id: atlas.id, name: atlas.name, x: atlas.x, y: atlas.y, progress: 0.65, locked: false, since: 140 }];
            s.top = [{ rank: 1, name: '[bot] Orion', score: 1480, you: false }, { rank: 2, name: 'YOU', score: 1240, you: true }, { rank: 3, name: '[bot] Atlas', score: 620, you: false }];
        },
    },
    /** Someone is locking you: LOCKING, its arc filling over the 2 s, then LOCKED. */
    warning: {
        ships: [orion], rocks: ROCKS,
        state: (s, t) => { s.me.angle = 0.4; const p = Math.min(1, (t % (LOCK_S + 1)) / LOCK_S); s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: p, locked: p >= 1, since: 100 }]; },
    },
    /** Locked by a ship that is off screen, and locking you back (the phone's usual case). */
    offscreen: {
        far: true,
        ships: [{ id: 6, name: 'Captain_Hammerfl', x: 820, y: 30, bubble: false, angle: Math.PI }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = 0.02; s.candidate = true;
            s.lock = { kind: 'ship', id: 6, x: 820, y: 30, name: 'Captain_Hammerfl', progress: 1, locked: true, inCone: true, hit: 52 };
            s.threats = [{ id: 6, name: 'Captain_Hammerfl', x: 820, y: 30, progress: 1, locked: true, since: 100 }, { id: 7, name: '[bot] Quill', x: -200, y: -900, progress: 0.4, locked: false, since: 160 }];
        },
    },
    /** Your lock off screen, its pointer reading HIT 80% (#80's cold start read a bare "80%" as a far ship's), and another off the top. */
    edgehit: {
        far: true,
        ships: [{ ...orion, x: 760, y: 120, angle: Math.PI }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = 0.15; s.candidate = true;
            s.lock = { kind: 'ship', id: orion.id, x: 760, y: 120, name: orion.name, progress: 1, locked: true, inCone: true, hit: 80 };
        },
    },
    /** The same lock just dropped, the ship still there out of the cone: LOST in the feedback slot. */
    lost: {
        ships: [{ ...orion, x: 230, y: 150, angle: Math.PI }], rocks: ROCKS,
        state: (s, t) => { s.me.angle = -0.9; if (t >= 0 && !s.notes.length) addNote(s, 'LOST', PALETTE.mid, s.nowMs); },
    },
    /** A missile on its way to you (#79). */
    missile: {
        ships: [orion], rocks: ROCKS,
        state: (s) => { s.missileInbound = true; s.threats = [{ id: orion.id, name: orion.name, x: orion.x, y: orion.y, progress: 1, locked: true, since: 100 }]; },
    },
    /** A lock charging both weapons: the laser ready at t = 2 s, the missile at 3 s, then a bolt's word in the slot. */
    weapons: {
        ships: [{ ...lyra, x: 200, y: -200 }], rocks: ROCKS,
        state: (s, t) => {
            s.me.angle = toward(200, -200); s.candidate = true; s.laser.shots = 3; s.missile.owned = true; s.thrusters = 3;
            lock(s, { ...lyra, x: 200, y: -200 }, Math.min(t, MISSILE_S) / LOCK_S, 80);
            if (t > 3.6 && !s.notes.length) addNote(s, 'MISS', PALETTE.mid, s.nowMs);
        },
    },
    /** Your bolt landed: KILL +250 in the slot. */
    kill: { ships: [], rocks: ROCKS, state: (s, t) => { if (t >= 0 && !s.notes.length) addNote(s, 'KILL +250', PALETTE.mine, s.nowMs); } },
    /** Shot down: the wait to respawn. */
    dead: {
        ships: [orion], rocks: ROCKS,
        state: (s, t) => { s.me.alive = false; s.me.respawnLeft = Math.max(0, 3 - t); s.me.death = { cause: 'bolt', killer: '[bot] Orion' }; s.top = top(0).filter((r) => !r.you); },
    },
    /** An ace (#107) has you in its lock, with an ordinary bot in view: both tags dim, the word reads first. */
    ace: {
        ships: [{ ...orion, name: '[ace] Orion' }, vega], rocks: ROCKS,
        state: (s, t) => {
            s.me.angle = 0.4; const p = Math.min(1, (t % (LOCK_S + 1)) / LOCK_S);
            s.threats = [{ id: orion.id, name: '[ace] Orion', x: orion.x, y: orion.y, progress: p, locked: p >= 1, since: 100 }];
        },
    },
    /** Shot down by an ace. */
    deadace: {
        ships: [{ ...orion, name: '[ace] Orion' }], rocks: ROCKS,
        state: (s, t) => { s.me.alive = false; s.me.respawnLeft = Math.max(0, 3 - t); s.me.death = { cause: 'bolt', killer: '[ace] Orion' }; s.top = top(0).filter((r) => !r.you); },
    },
    /** Locked with the laser ready, but the target has slipped out of the cone (the lock's grace): the chance dim, no Q. */
    grace: {
        ships: [vega, lyra], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(vega.x, vega.y) + 0.9; s.laser.shots = 2; lock(s, vega, 1.5, 52); s.lock!.inCone = false; },
    },
    /** Your target low on the left, behind the corner block: its words go above it. */
    lowleft: {
        ships: [{ ...vega, x: -470, y: 230 }], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(-470, 230); lock(s, { ...vega, x: -470, y: 230 }, 0.7, 80); },
    },
    /** Your target armed, down in the corner block itself (seen live, #72). */
    corner: {
        far: true,
        ships: [{ ...vega, x: -500, y: 280 }], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(-500, 280); s.candidate = true; lock(s, { ...vega, x: -500, y: 280 }, 1.5, 80); },
    },
    /** Your target up behind the top 3, at the top edge (seen live). */
    topright: {
        far: true,
        ships: [{ ...vega, x: 520, y: -320 }], rocks: ROCKS,
        state: (s) => { s.me.angle = toward(520, -320); s.candidate = true; lock(s, { ...vega, x: 520, y: -320 }, 0.6, 80); },
    },
    /** Your lock on a special rock up where the warning goes, while someone locks you (the cold start, #80). */
    warnrock: {
        far: true,
        ships: [{ ...orion, x: -420, y: 200, angle: -0.4 }], rocks: [...ROCKS, { x: 40, y: -275, k: 1, special: true }],
        state: (s) => {
            s.me.angle = toward(40, -275); s.candidate = true;
            s.lock = { kind: 'rock', id: 99, x: 40, y: -275, name: '', progress: 1, locked: true, inCone: true, hit: 80 };
            s.threats = [{ id: orion.id, name: orion.name, x: -420, y: 200, progress: 0.6, locked: false, since: 100 }];
        },
    },
    /** Someone locking you from near the top centre, where the warning sits (seen live, #72). */
    topship: {
        far: true,
        ships: [{ ...orion, x: 40, y: -270, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s, t) => { s.me.angle = 0.4; const p = Math.min(1, (t % (LOCK_S + 1)) / LOCK_S); s.threats = [{ id: orion.id, name: orion.name, x: 40, y: -270, progress: p, locked: p >= 1, since: 100 }]; },
    },
    /** An attacker off the left edge that you lock back, and another ship beside it (the phone's pile-up, #72). */
    pile: {
        far: true,
        ships: [{ ...orion, x: -620, y: 60, angle: 0 }, { ...lyra, x: -260, y: 90 }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = Math.PI; s.candidate = true;
            s.lock = { kind: 'ship', id: orion.id, x: -620, y: 60, name: orion.name, progress: 0.7, locked: false, inCone: true, hit: 80 };
            s.threats = [{ id: orion.id, name: orion.name, x: -620, y: 60, progress: 0.6, locked: false, since: 100 }];
        },
    },
    /** Locked by a ship just off the top edge (#90's shots: its pointer under LOCKED). */
    offtop: {
        ships: [{ ...orion, x: 60, y: -390, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 0.4; s.threats = [{ id: orion.id, name: orion.name, x: 60, y: -390, progress: 1, locked: true, since: 100 }]; },
    },
    /** The same with its missile on the way: MISSILE's frame. */
    offtopm: {
        ships: [{ ...orion, x: 60, y: -390, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 0.4; s.missileInbound = true; s.threats = [{ id: orion.id, name: orion.name, x: 60, y: -390, progress: 1, locked: true, since: 100 }]; },
    },
    /** Locked by a ship just off the top of a phone, with its missile on the way. */
    offtopp: {
        ships: [{ ...orion, x: 60, y: -880, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 0.4; s.missileInbound = true; s.threats = [{ id: orion.id, name: orion.name, x: 60, y: -880, progress: 1, locked: true, since: 100 }]; },
    },
    /** The same, no missile. */
    offtopp2: {
        ships: [{ ...orion, x: 60, y: -880, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 0.4; s.threats = [{ id: orion.id, name: orion.name, x: 60, y: -880, progress: 1, locked: true, since: 100 }]; },
    },
    /** The live busy fight's case: a missile from a ship just inside the top edge, which you lock back. */
    edgetop: {
        far: true,
        ships: [{ ...orion, x: 50, y: -330, angle: Math.PI / 2 }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = -Math.PI / 2 + 0.15; s.candidate = true; s.missileInbound = true; s.bubble = true;
            s.lock = { kind: 'ship', id: orion.id, x: 50, y: -330, name: orion.name, progress: 1, locked: true, inCone: true, hit: 80 };
            s.threats = [{ id: orion.id, name: orion.name, x: 50, y: -330, progress: 1, locked: true, since: 100 }];
        },
    },
    /** The busy fight on a phone: the ship locking you (and locked back) at the top, a passer-by at the lower slot. */
    crowdtop: {
        far: true,
        ships: [{ ...orion, x: 40, y: -300, angle: Math.PI / 2 }, { ...lyra, x: 110, y: -150 }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = -Math.PI / 2 + 0.1; s.candidate = true; s.missileInbound = true; s.bubble = true;
            s.lock = { kind: 'ship', id: orion.id, x: 40, y: -300, name: orion.name, progress: 1, locked: true, inCone: true, hit: 80 };
            s.threats = [{ id: orion.id, name: orion.name, x: 40, y: -300, progress: 1, locked: true, since: 100 }];
        },
    },
    /** The live phone fight: the ship you lock back is under the top slot and a passer-by under the lower one, so the name steps aside. */
    sharedp: {
        far: true,
        ships: [{ ...orion, x: 70, y: -190, angle: Math.PI / 2 }, { ...lyra, x: 10, y: 110 }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = -1.2; s.candidate = true; s.missileInbound = true; s.bubble = true;
            s.lock = { kind: 'ship', id: orion.id, x: 70, y: -190, name: orion.name, progress: 1, locked: true, inCone: true, hit: 80 };
            s.threats = [{ id: orion.id, name: orion.name, x: 70, y: -190, progress: 1, locked: true, since: 100 }];
        },
    },
    /** Locked by a ship whose centre is just past the left edge (#90's shots: its name twice, pointer and tag). */
    offleft: {
        ships: [{ ...orion, x: -655, y: 40, angle: 0 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 2.6; s.threats = [{ id: orion.id, name: orion.name, x: -655, y: 40, progress: 1, locked: true, since: 100 }]; },
    },
    /** The same on a phone's width. */
    offleftp: {
        ships: [{ ...orion, x: -410, y: 40, angle: 0 }], rocks: ROCKS,
        state: (s) => { s.me.angle = 2.6; s.threats = [{ id: orion.id, name: orion.name, x: -410, y: 40, progress: 1, locked: true, since: 100 }]; },
    },
    /** Special rocks among plain ones of the same size, near and far (#80: a phone in a bright room). */
    special: {
        ships: [], rocks: [
            { x: -120, y: -60, k: 1, special: true }, { x: -60, y: -60, k: 1 }, { x: 0, y: -90, k: 1, special: true }, { x: 60, y: -60, k: 1 }, { x: 120, y: -60, k: 1, special: true },
            { x: -140, y: 90, k: 2 }, { x: -60, y: 100, k: 1, special: true }, { x: 40, y: 110, k: 3 }, { x: 140, y: 90, k: 1, special: true },
        ],
        state: (s) => { s.me.angle = -Math.PI / 2; },
    },
    /** On a phone: your target low on the screen, and an attacker off the bottom-left, both by the buttons (seen live). */
    low: {
        far: true,
        ships: [{ ...vega, x: 60, y: 300 }, { ...orion, x: -330, y: 520 }], rocks: ROCKS,
        state: (s) => {
            s.me.angle = toward(60, 300); s.candidate = true; lock(s, { ...vega, x: 60, y: 300 }, 1.5, 52);
            s.threats = [{ id: orion.id, name: orion.name, x: -330, y: 520, progress: 0.5, locked: false, since: 100 }];
        },
    },
    /** Hit a rock that is still on your ship's spot, a big one, with a special one by it. */
    rockdeath: {
        ships: [], rocks: [...ROCKS, { x: 20, y: 70, k: 3 }, { x: -40, y: 110, k: 1, special: true }],
        state: (s) => { s.me.alive = false; s.me.respawnLeft = 2.2; s.me.death = { cause: 'rock', killer: '' }; },
    },
    /** Shot down by a ship we have no name for (it left, or we never saw it). */
    nameless: { ships: [], rocks: ROCKS, state: (s) => { s.me.alive = false; s.me.respawnLeft = 2.2; s.me.death = { cause: 'bolt', killer: '' }; } },
    /** Hit a rock. */
    rock: { ships: [], rocks: ROCKS, state: (s) => { s.me.alive = false; s.me.respawnLeft = 2.2; s.me.death = { cause: 'rock', killer: '' }; } },
    /** Long names, lag, your own row outside the three. */
    long: {
        ships: [{ ...orion, name: 'Captain_Hammerfl' }], rocks: ROCKS,
        state: (s) => {
            s.pingMs = 310;
            s.threats = [{ id: orion.id, name: 'Captain_Hammerfl', x: orion.x, y: orion.y, progress: 1, locked: true, since: 100 }];
            s.top = [{ rank: 1, name: 'Captain_Hammerfl', score: 12310, you: false }, { rank: 2, name: '[bot] Wolfgang_Amad', score: 9960, you: false }, { rank: 3, name: '[bot] Lyra', score: 4960, you: false }, { rank: 7, name: 'YOU', score: 240, you: true }];
        },
    },
};

if (Q.has('list')) console.log(Object.keys(PRESETS).join(' '));

async function main(): Promise<void> {
    await fontReady();
    const app = new Application();
    await app.init({ width: W, height: H, background: 0x000000, antialias: false, resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true, preference: 'webgl' });
    document.body.appendChild(app.canvas);
    const sheet: Spritesheet = await Assets.load('assets/spritesheet.json');
    const name = Q.get('preset') ?? 'armed';
    const scene = PRESETS[name] ?? PRESETS.armed;
    const touch = Q.get('touch') === '1' || isPhone(W);
    /** A phone sees 390 px of world at scale 1: bring the scene in so it matches the design's phone frames. */
    const K = isPhone(W) && !scene.far ? 0.5 : 1;

    const world = new Container();
    world.position.set(W / 2, H / 2);
    const stars = new Graphics();
    for (let i = 0, s = 7; i < 140; i++) {
        s = (s * 1664525 + 1013904223) >>> 0;
        const x = (s % 2000) - 1000;
        s = (s * 1664525 + 1013904223) >>> 0;
        const y = (s % 1400) - 700, z = (s >> 8) % 3 + 1;
        stars.rect(x, y, z, z).fill({ color: 0xffffff, alpha: z === 1 ? 0.55 : 0.9 });
    }
    const rocks = new Container();
    const glows = new Container();
    world.addChild(stars, glows, rocks);
    const fx = new Graphics();
    const fxText = new Container();
    world.addChild(fx, fxText);
    const gui = new Container();
    app.stage.addChild(world, gui);
    const dropStyle = new TextStyle({ fontFamily: FONT, fontSize: 12, fill: 0xffffff, align: 'center', letterSpacing: 1, stroke: { color: 0x000000, width: 3 } });
    const hud = new Hud(world, world.getChildIndex(glows), gui);
    const fade = (x: number, y: number, r: number) => hud.rockAlpha(x + W / 2, y + H / 2, r, W, H);
    const placed: Array<{ sp: Sprite; r: number; lit?: Sprite[] }> = [];
    for (const r of scene.rocks) {
        const sp = new Sprite(sheet.textures[`rock${r.k}.png`]);
        sp.anchor.set(0.5);
        sp.position.set(r.x * K, r.y * K);
        placed.push({ sp, r: [0, 10, 15, 25][r.k] });
        rocks.addChild(sp);
        if (r.special) {
            const { glow, lit } = specialRock(sp, 10, glows, rocks);
            glow.position.copyFrom(sp.position);
            lit.position.copyFrom(sp.position);
            placed[placed.length - 1].lit = [glow, lit];
        }
    }
    const ship = (x: number, y: number, a: number) => {
        const sp = new Sprite(sheet.textures['player.png']);
        sp.anchor.set(0.5);
        sp.position.set(x, y);
        sp.rotation = a + Math.PI / 2;
        world.addChild(sp);
        return sp;
    };
    const me = ship(0, 0, 0);
    for (const sh of scene.ships) ship(sh.x * K, sh.y * K, sh.angle);
    let buttons: MobileControls | undefined;
    if (touch) {
        buttons = new MobileControls(W, H);
        buttons.insertInto(gui);
        gui.setChildIndex(gui.children[gui.children.length - 1], 0);
    }

    const s = emptyHud(W, H, touch, 'Nova');
    // Frozen frames start on a whole second, so pulses and flashes are at the same phase in every shot.
    const start = AT !== undefined ? Math.floor(performance.now() / 1000) * 1000 : performance.now();
    app.ticker.add(() => {
        const now = AT !== undefined ? start + AT : performance.now();
        const t = (now - start) / 1000;
        const keep = s.notes;
        Object.assign(s, emptyHud(W, H, touch, 'Nova'), { notes: keep });
        s.nowMs = now;
        s.me.alive = true;
        s.me.score = 1240;
        s.top = top(1240);
        s.ships = scene.ships.map(({ angle: _a, ...rest }) => rest);
        scene.state(s, t);
        charge(s);
        for (const o of [...s.ships, ...s.threats, ...(s.lock ? [s.lock] : [])]) { o.x *= K; o.y *= K; }
        me.rotation = s.me.angle + Math.PI / 2;
        me.visible = s.me.alive;
        buttons?.setVisible(s.me.alive);
        hud.draw(s);
        fx.clear();
        fxText.removeChildren().forEach((c) => c.destroy());
        for (const l of scene.fx?.(fx, now, K) ?? []) {
            const tx = new Text({ text: l.text, style: dropStyle });
            tx.anchor.set(0.5, 0);
            tx.position.set(l.x, l.y);
            fxText.addChild(tx);
        }
        for (const { sp, r, lit } of placed) {
            sp.alpha = fade(sp.x, sp.y, r);
            // As the game does (AsteroidField): the glow and the bright overlay fade with the rock.
            if (lit) lit[0].alpha = sp.alpha, lit[1].alpha = SPECIAL_LIT * sp.alpha;
        }
    });
    (window as unknown as { __hud: unknown }).__hud = { state: s, shown: () => hud.shown(), presets: Object.keys(PRESETS) };
}

void main();
