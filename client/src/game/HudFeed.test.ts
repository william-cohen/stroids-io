import { describe, expect, it } from 'vitest';
import { BUBBLE_RECHARGE_TICKS, INPUT_FIRE_LASER, INPUT_FIRE_MISSILE, INPUT_THRUST, LockKind, RESPAWN_TICKS, TICK_RATE, breakRock, makeField, type Snapshot } from '@stroids/shared';
import { HudFeed } from './HudFeed';

const words = (f: HudFeed) => f.state.notes.map((n) => n.text);

describe('Q with nothing to shoot at', () => {
    it('says NO LOCK once per press while the laser is ready and nothing is locked in the cone', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(INPUT_FIRE_LASER | INPUT_THRUST, 16); // still held: no second word
        f.pressed(0, 32);
        f.pressed(INPUT_FIRE_LASER, 48);
        expect(words(f)).toEqual(['NO LOCK', 'NO LOCK']);
    });

    it('says nothing when the shot goes (locked in the cone), or while dead', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.lock = { kind: 'ship', id: 2, x: 0, y: 0, name: 'Orion', progress: 1, locked: true, inCone: true, hit: 80 };
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(0, 16);
        f.state.me.alive = false;
        f.state.lock = undefined;
        f.pressed(INPUT_FIRE_LASER, 32);
        expect(words(f)).toEqual([]);
    });
});

describe('a weapon still charging', () => {
    it('says CHARGING and its seconds left, before NO LOCK, locked or not', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.laser.left = 3.14;
        f.pressed(INPUT_FIRE_LASER, 0);
        expect(words(f)).toEqual(['CHARGING 3.2']);
        f.pressed(0, 16);
        f.state.lock = { kind: 'ship', id: 2, x: 0, y: 0, name: 'Orion', progress: 1, locked: true, inCone: true, hit: 80 };
        f.state.laser.left = 0.02;
        f.pressed(INPUT_FIRE_LASER, 32);
        expect(words(f)).toEqual(['CHARGING 0.1']);
    });

    it('once per press, and a new press takes the last one\'s place instead of stacking', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        for (let i = 0; i < 6; i++) {
            f.state.laser.left = 5 - i * 0.25;
            f.pressed(INPUT_FIRE_LASER, i * 100);
            f.pressed(INPUT_FIRE_LASER, i * 100 + 16); // still held
            f.pressed(0, i * 100 + 50);
        }
        expect(words(f)).toEqual(['CHARGING 3.8']);
    });

    it('E charging says so too; without the launcher it is still NO MISSILE', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.missile.left = 6;
        f.pressed(INPUT_FIRE_MISSILE, 0);
        f.pressed(0, 16);
        f.state.missile.owned = true;
        f.pressed(INPUT_FIRE_MISSILE, 32);
        expect(words(f)).toEqual(['NO MISSILE', 'CHARGING 6.0']);
    });
});

describe('E with nothing to fire', () => {
    const lock = (kind: 'ship' | 'rock', locked: boolean) => ({ kind, id: 2, x: 0, y: 0, name: kind === 'ship' ? 'Orion' : '', progress: locked ? 1 : 0.5, locked, inCone: false, hit: 80 });

    it('says NO MISSILE once per press without the launcher', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_MISSILE, 0);
        f.pressed(INPUT_FIRE_MISSILE, 16);
        f.pressed(0, 32);
        f.state.lock = lock('ship', true);
        f.pressed(INPUT_FIRE_MISSILE, 48);
        expect(words(f)).toEqual(['NO MISSILE', 'NO MISSILE']);
    });

    it('says NO LOCK with the launcher ready and no ship locked: none, still locking, or a rock', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.missile.owned = true;
        for (const l of [undefined, lock('ship', false), lock('rock', true)]) {
            f.state.lock = l;
            f.pressed(INPUT_FIRE_MISSILE, 0);
            f.pressed(0, 16);
        }
        expect(words(f)).toEqual(['NO LOCK', 'NO LOCK', 'NO LOCK']);
    });

    it('says nothing when it fires (a ship locked, out of the cone too), or while dead', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.state.missile.owned = true;
        f.state.lock = lock('ship', true);
        f.pressed(INPUT_FIRE_MISSILE, 0);
        f.pressed(0, 16);
        f.state.lock = undefined;
        f.state.me.alive = false;
        f.pressed(INPUT_FIRE_MISSILE, 64);
        f.state.missile.owned = false;
        f.pressed(0, 80);
        f.pressed(INPUT_FIRE_MISSILE, 96);
        expect(words(f)).toEqual([]);
    });

    it('Q and E each have their own press: holding one does not hide the other', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        f.state.me.alive = true;
        f.pressed(INPUT_FIRE_LASER, 0);
        f.pressed(INPUT_FIRE_LASER | INPUT_FIRE_MISSILE, 16);
        expect(words(f)).toEqual(['NO LOCK', 'NO MISSILE']);
    });
});

describe('the death screen before the server says', () => {
    // Just what deathAt reads: the predictor's missile hits, and the ships' names.
    const session = (pierce: Record<number, number>) => ({
        predictor: { pierceAt: (t: number) => pierce[t] ?? 0 },
        interp: { get: (id: number) => (id === 9 ? { name: 'Orion' } : undefined) },
    }) as unknown as Parameters<HudFeed['onDied']>[1];
    const deathAt = (f: HudFeed, tick: number, s: ReturnType<typeof session>) =>
        (f as unknown as { deathAt(t: number, s: unknown): { cause: string; killer: string } }).deathAt(tick, s);

    it('names the missile a prediction ran into us the tick before, not a rock', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        expect(deathAt(f, 100, session({ 99: 9 }))).toEqual({ cause: 'missile', killer: 'Orion' });
    });

    it('is a rock when nothing else hit us then', () => {
        const f = new HudFeed(1280, 720, false, 'Nova');
        expect(deathAt(f, 100, session({ 90: 9 }))).toEqual({ cause: 'rock', killer: '' });
    });
});

describe('a rock death with a missile on us', () => {
    // The frames as Game.ts makes them: alive with Orion's missile closing, then a rock kills us first.
    it('says YOU HIT A ROCK from its first frame, not the missile', () => {
        const state = { score: 50, respawnTick: 0, lasers: 1, missile: false, thrusters: 0, bubble: false };
        const session = {
            latest: undefined, field: undefined, welcome: { you: 1 },
            predictor: { state, pierceAt: () => 0 },
            missileHud: () => ({ left: 0, cooldown: 13, inbound: { id: 5, x: 40, y: 0, shooter: 9 } }),
            topNow: () => [], interp: new Map([[9, { id: 9, name: 'Orion', drawn: true, pose: { x: 300, y: 0, alive: true, bubble: false } }]]),
        } as unknown as Parameters<HudFeed['update']>[0];
        const f = new HudFeed(1280, 720, false, 'Nova');
        const view = { center: { x: 0, y: 0 }, scale: { x: 1 } } as unknown as Parameters<HudFeed['update']>[2];
        const pose = { x: 0, y: 0, angle: 0, alive: true } as unknown as Parameters<HudFeed['update']>[1];
        for (let t = 96; t < 100; t++) expect(f.update(session, pose, view, t, t * 33, 100).missileInbound).toBe(true);
        // Dead on tick 100 by a rock: no bolt, no missile hit predicted, the server's Died not yet here.
        state.respawnTick = 100 + RESPAWN_TICKS;
        const dead = { ...pose, alive: false } as typeof pose;
        for (let t = 100; t < 104; t++) expect(f.update(session, dead, view, t, t * 33, 100).me.death).toEqual({ cause: 'rock', killer: '' });
    });
});

describe("the corner's shield sign (#100)", () => {
    // Our bubble as the predictor has it: taken at tick 100, back BUBBLE_RECHARGE_TICKS later.
    const frame = (bubble: boolean, readyTick: number, tick: number) => {
        const state = { score: 0, respawnTick: 0, lasers: 1, missile: false, thrusters: 2, bubble, bubbleReadyTick: readyTick };
        const session = {
            latest: undefined, field: undefined, welcome: { you: 1 },
            predictor: { state, pierceAt: () => 0 },
            missileHud: () => ({ left: 0, cooldown: 13, inbound: undefined }),
            topNow: () => [], interp: new Map(),
        } as unknown as Parameters<HudFeed['update']>[0];
        const view = { center: { x: 0, y: 0 }, scale: { x: 1 } } as unknown as Parameters<HudFeed['update']>[2];
        const pose = { x: 0, y: 0, angle: 0, alive: true } as unknown as Parameters<HudFeed['update']>[1];
        return new HudFeed(1280, 720, false, 'Nova').update(session, pose, view, tick, tick * 33, 50);
    };
    const back = 100 + BUBBLE_RECHARGE_TICKS;

    it('is up, nothing left, with no hit', () => {
        expect(frame(true, 0, 500)).toMatchObject({ bubble: true, bubbleLeft: 0, thrusters: 2 });
    });
    it('counts down from the hit to the bubble coming back', () => {
        expect(frame(true, back, 100).bubbleLeft).toBeCloseTo(BUBBLE_RECHARGE_TICKS / TICK_RATE);
        expect(frame(true, back, back - TICK_RATE).bubbleLeft).toBeCloseTo(1);
        expect(frame(true, back, back).bubbleLeft).toBe(0);
    });
    it('has nothing to show without a bubble', () => {
        expect(frame(false, 0, 500)).toMatchObject({ bubble: false, bubbleLeft: 0 });
    });
});

describe('LOST: a complete lock that drops with its target still there', () => {
    const field = makeField(7);
    const ship = (id: number, alive = true) => ({ id, ship: { alive } });
    const snap = (others: ReturnType<typeof ship>[], youAlive = true, tick = 100) => ({ tick, you: { alive: youAlive }, others }) as unknown as Snapshot;
    const locked = (kind: LockKind, id: number, done = true) => ({ kind, id, progress: done ? 1 : 0.6, locked: done });
    type Lost = { lost(l: ReturnType<typeof locked> | undefined, s: Snapshot, f: typeof field): boolean; held: unknown };
    /** The frames' locks in order, the last one's snapshot: whether that frame says LOST. */
    const run = (frames: (ReturnType<typeof locked> | undefined)[], last: Snapshot) => {
        const f = new HudFeed(1280, 720, false, 'Nova') as unknown as Lost;
        let said = false;
        frames.forEach((l, i) => { said = f.lost(l, i === frames.length - 1 ? last : snap([ship(4)]), field); });
        return said;
    };

    it('says LOST when a complete lock on a ship still alive drops', () => {
        expect(run([locked(LockKind.Ship, 4), undefined], snap([ship(4)]))).toBe(true);
    });
    it('says LOST when a complete lock on a rock still whole drops', () => {
        expect(run([locked(LockKind.Rock, 6), undefined], snap([]))).toBe(true);
    });
    it('says nothing for a lock that was still building', () => {
        expect(run([locked(LockKind.Ship, 4, false), undefined], snap([ship(4)]))).toBe(false);
    });
    it('says nothing when the target died (we killed it, or anything did)', () => {
        expect(run([locked(LockKind.Ship, 4), undefined], snap([ship(4, false)]))).toBe(false);
    });
    it('says nothing when the target left or went out of view', () => {
        expect(run([locked(LockKind.Ship, 4), undefined], snap([ship(9)]))).toBe(false);
    });
    it('says nothing when the rock was broken', () => {
        const f = makeField(7);
        breakRock(f, 6, 100);
        const g = new HudFeed(1280, 720, false, 'Nova') as unknown as Lost;
        g.lost(locked(LockKind.Rock, 6), snap([]), f);
        expect(g.lost(undefined, snap([], true, 101), f)).toBe(false);
    });
    it('says nothing when we died: the server says so, or our death came first and cleared the lock', () => {
        expect(run([locked(LockKind.Ship, 4), undefined], snap([ship(4)], false))).toBe(false);
        const f = new HudFeed(1280, 720, false, 'Nova') as unknown as Lost;
        f.lost(locked(LockKind.Ship, 4), snap([ship(4)]), field);
        f.held = undefined; // what update() does on a frame we are dead in
        expect(f.lost(undefined, snap([ship(4)]), field)).toBe(false);
    });
    it('says nothing when the lock went straight on to another target', () => {
        expect(run([locked(LockKind.Ship, 4), locked(LockKind.Ship, 5, false)], snap([ship(4), ship(5)]))).toBe(false);
        expect(run([locked(LockKind.Ship, 4), locked(LockKind.Rock, 6, false), undefined], snap([ship(4)]))).toBe(false);
    });
    it('says it once, not every frame after', () => {
        expect(run([locked(LockKind.Ship, 4), undefined, undefined], snap([ship(4)]))).toBe(false);
    });
});
