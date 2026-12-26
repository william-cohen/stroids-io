import {
    INPUT_FIRE_LASER, INPUT_FIRE_MISSILE,
    DeathCause, EffectKind, KILL_POINTS, LOCK_RANGE, LOCK_TICKS, LockKind, MISSILE_LOCK_TICKS, RESPAWN_TICKS, SNAPSHOT_EVERY, ShotResult, TELEGRAPH_TICKS, TICK_RATE, angleToRadians, asteroidAt, asteroidsNear,
    hitChance, inArc, inLockRange, insideWalls, isSpecial, makeNearIndex, rockTaken, rocksInTheWay,
    type AsteroidField, type Died, type EffectAt, type LockView, type NearIndex, type Point, type Shot, type Snapshot,
} from '@stroids/shared';
import type { Session } from '../net/Session';
import type { Pose } from '../predict/Predictor';
import { bubblePhase } from './combat/Bubble';
import { shownLock, shownThreats } from './combat/lockState';
import { addNote, emptyHud, type HudDeath, type HudState, type HudWeapon } from './hud/HudState';
import { PALETTE } from './hud/palette';

/** The camera, as much as the HUD needs: the world point at the screen's centre and the zoom. */
export interface View { center: Point; scale: { x: number } }

/**
 * Fills the one HudState the HUD draws, each frame, from the session (the latest snapshot, the
 * interpolated ships, our prediction) and the field. The HUD itself reads none of these.
 */
export class HudFeed {
    readonly state: HudState;
    private index: NearIndex | undefined;
    private readonly way: number[] = [];
    private readonly p: Point = { x: 0, y: 0 };
    /** The last bolt known to strike us: who fired it (the id, so a rename shows) and the tick it lands. */
    private lastHit: { shooter: number; landTick: number } | undefined;
    /** The ticks of kills the server is paying us for, whose word is not yet said (`onEffect`), earliest first. */
    private readonly kills: number[] = [];
    /** What killed us, once the server's Died says (it overrides the guess from `lastHit`). */
    private died: { tick: number; cause: HudDeath['cause']; killer: number } | undefined;
    private nose = { x: 0, y: 0, angle: 0 };
    private candidate = false;
    /** Names of ships seen this session, so a killer who has since left still has one. */
    private readonly names = new Map<number, string>();

    constructor(width: number, height: number, touch: boolean, name: string) {
        this.state = emptyHud(width, height, touch, name);
    }

    resize(width: number, height: number): void {
        this.state.width = width;
        this.state.height = height;
    }

    /** Between sessions: nothing of the last one shows. */
    clear(): void {
        const s = this.state;
        s.lock = undefined;
        s.threats = [];
        s.ships = [];
        s.top = [];
        s.notes = [];
        s.candidate = false;
        s.me.alive = false;
        s.me.death = undefined;
        this.lastHit = undefined;
        this.died = undefined;
        this.kills.length = 0;
        this.held = undefined;
        this.spent = undefined;
        this.doubt = undefined;
        this.judged.lockAt = this.judged.candidateAt = this.noseAt = NaN;
    }

    /** A bolt was heard of. One fired at us is remembered, to say who killed us before Died arrives. */
    onShot(shot: Shot, session: Session): void {
        const you = session.welcome?.you;
        if (shot.result === ShotResult.Ship && shot.struck === you) {
            this.lastHit = { shooter: shot.shooter, landTick: shot.landTick };
        }
    }

    /**
     * What the player holds this frame (keys or touch buttons). A trigger that fires nothing says
     * why, once per press: with a lock it can use that hasn't charged it yet, LOCKING and the
     * seconds of lock left for that weapon (#111; it was CHARGING, #100); with none (nothing locked,
     * or the target out of the cone, which the server waits for) NO LOCK. E without the launcher
     * says NO MISSILE, and on a rock NO LOCK: a missile needs a ship.
     */
    pressed(bits: number, nowMs: number): void {
        const q = (bits & INPUT_FIRE_LASER) !== 0, e = (bits & INPUT_FIRE_MISSILE) !== 0, s = this.state;
        if (q && !this.firing && s.me.alive && s.laser.owned) why(s, s.laser, nowMs);
        if (e && !this.launching && s.me.alive) {
            if (!s.missile.owned) addNote(s, 'NO MISSILE', PALETTE.mid, nowMs);
            else why(s, s.missile, nowMs);
        }
        this.firing = q;
        this.launching = e;
    }

    private firing = false;
    private launching = false;

    /**
     * One of our own bolts landed that didn't kill: its word goes in the feedback slot. `past`: a rock
     * behind the target took the bolt, which reads as a miss. A kill's word is `onEffect`'s.
     */
    onLanded(shot: Shot, absorbed: boolean, nowMs: number, past = false): void {
        if (absorbed) addNote(this.state, 'SHIELDED', PALETTE.light, nowMs);
        else if (shot.result === ShotResult.Wide || past) addNote(this.state, 'MISS', PALETTE.mid, nowMs);
        else if (shot.result === ShotResult.Rock) addNote(this.state, 'BLOCKED', PALETTE.mid, nowMs);
    }

    /**
     * The server told us of points landing. A kill's (KILL_POINTS, 15 ticks after the kill) is the server
     * paying us for it, once, wherever the victim is and whatever killed it: its word, KILL +250, is said
     * when the kill is drawn (`update`, at the interp tick), not when a bolt lands, which a volley's later
     * bolts do on a ship already dead.
     */
    onEffect(e: EffectAt): void {
        if (e.kind !== EffectKind.Points || e.value !== KILL_POINTS) return;
        const at = e.tick - TELEGRAPH_TICKS;
        let i = this.kills.length;
        while (i > 0 && this.kills[i - 1] > at) i--;
        this.kills.splice(i, 0, at);
    }

    /** The server says a ship died; ours, and the cause and the killer's name, are kept for the death screen. */
    onDied(d: Died, session: Session): void {
        if (d.id !== session.welcome?.you) return;
        const cause = d.cause === DeathCause.Bolt ? 'bolt' : d.cause === DeathCause.Missile ? 'missile' : 'rock';
        // The killer's name is looked up each frame the death screen is up (`deathAt`), so a rename shows.
        this.died = { tick: d.tick, cause, killer: d.killer ?? 0 };
    }

    /**
     * One frame. `tick` is the predicted tick (our ship and the rocks), `pingMs` the round trip.
     * Call after the session's frame, so `pose` and the interpolated ships are this frame's.
     */
    update(session: Session, pose: Pose, view: View, tick: number, nowMs: number, pingMs: number): HudState {
        const s = this.state;
        s.nowMs = nowMs;
        s.view.x = view.center.x;
        s.view.y = view.center.y;
        s.view.scale = view.scale.x;
        s.pingMs = pingMs;
        // A kill we are paid for is said as it is drawn: the interp tick has reached it.
        while (this.kills.length && this.kills[0] <= session.clock.interpTick(nowMs)) {
            this.kills.shift();
            addNote(s, `KILL +${KILL_POINTS}`, PALETTE.mine, nowMs);
        }
        const snap = session.latest, field = session.field, you = session.welcome?.you;
        const state = session.predictor.state;
        const me = s.me;
        me.alive = pose.alive;
        me.x = pose.x;
        me.y = pose.y;
        me.angle = angleToRadians(pose.angle);
        me.score = state.score;
        me.respawnTotal = RESPAWN_TICKS / TICK_RATE;
        me.respawnLeft = pose.alive ? 0 : Math.max(0, (state.respawnTick - tick) / TICK_RATE);
        me.death = pose.alive ? undefined : this.deathAt(state.respawnTick - RESPAWN_TICKS, session);

        // The loadout: what our ship has, as predicted. The weapons' charge is the lock's, below.
        s.laser.owned = true;
        s.laser.shots = state.lasers;
        s.missile.owned = state.missile;
        charge(s.laser, undefined, 0, false);
        charge(s.missile, undefined, 0, false);
        const m = session.missileHud(pose);
        s.missileInbound = pose.alive && m.inbound !== undefined;
        s.thrusters = state.thrusters;
        s.bubble = state.bubble;
        // Down (popping or refilling) as Bubble.ts draws it: the seconds until it's back.
        const bp = bubblePhase(state, tick).phase;
        s.bubbleLeft = bp === 'popping' || bp === 'down' ? Math.max(0, (state.bubbleReadyTick - tick) / TICK_RATE) : 0;

        s.top = session.topNow().map((r) => ({ rank: r.rank, name: r.name, score: r.score, you: r.you }));

        s.ships.length = 0;
        for (const track of session.interp.values()) {
            if (!track.drawn || !track.pose.alive) continue;
            s.ships.push({ id: track.id, name: track.name, x: track.pose.x, y: track.pose.y, bubble: track.pose.bubble });
            if (track.name && this.names.get(track.id) !== track.name) {
                if (this.names.size >= 512) this.names.clear();
                this.names.set(track.id, track.name);
            }
        }

        s.lock = undefined;
        s.threats = [];
        s.candidate = false;
        if (!snap || !field || you === undefined || !pose.alive) {
            this.noseAt = NaN; // dead: the nose kept is from before
            this.held = undefined; // and a lock that ends with us is no LOST
            this.spent = undefined;
            this.doubt = undefined;
            return s;
        }
        if (this.index?.field !== field) this.index = makeNearIndex(field);

        // The tick each key went down, as the server will have it (see `spend`).
        this.fireDown = this.firing ? Math.min(this.fireDown, Math.floor(tick) + 1) : Infinity;
        this.launchDown = this.launching ? Math.min(this.launchDown, Math.floor(tick) + 1) : Infinity;
        if (this.spent && (this.firing || this.launching)) this.spent.until = Math.max(this.spent.until, Math.floor(tick) + 1);
        let mine = this.lockNow(snap);
        let lock = shownLock(mine, tick);
        if (this.lost(lock, snap, field)) addNote(s, 'LOST', PALETTE.mid, nowMs);
        if (lock) {
            const at = this.targetAt(lock.kind, lock.id, session, field, tick);
            if (at) {
                const n = rocksInTheWay(this.index, tick, pose.x, pose.y, at.x, at.y, this.way, lock.kind === LockKind.Rock ? lock.id : -1);
                const ship = lock.kind === LockKind.Ship, missile = ship && state.missile, inCone = this.lockSeen(lock.kind, lock.id, at, session, field, tick);
                // A key held on a lock that has charged its weapon fires now (the missile first, as the
                // server has it), and that uses the lock up: it shows starting again at once.
                const ago = tick - mine.since;
                const keyed = this.launching && missile && ago >= MISSILE_LOCK_TICKS ? MISSILE_LOCK_TICKS : this.firing && ago >= LOCK_TICKS ? LOCK_TICKS : 0;
                const fired = inCone ? keyed : 0;
                // Held out of the cone as we judge it, the server may judge it in and fire: we don't
                // know till a snapshot past now says, so till then nothing shows READY (`doubted`).
                if (keyed && !inCone) this.doubt = { kind: lock.kind, id: lock.id, tick: Math.floor(tick) + 1 };
                if (fired) {
                    this.spend(mine, fired, snap.tick, tick);
                    mine = this.lockNow(snap);
                    lock = shownLock(mine, tick)!;
                }
                const held = tick - mine.since;
                s.lock = {
                    kind: ship ? 'ship' : 'rock', id: lock.id, x: at.x, y: at.y,
                    name: ship ? session.interp.get(lock.id)?.name ?? '' : '',
                    progress: lock.progress, locked: lock.locked,
                    missile: missile ? Math.max(0, Math.min(1, (held - LOCK_TICKS) / (MISSILE_LOCK_TICKS - LOCK_TICKS))) : undefined,
                    inCone, hit: Math.round(hitChance(n) * 100),
                };
                const sure = inCone && !this.doubted(snap, lock);
                charge(s.laser, held, LOCK_TICKS, sure);
                if (missile) charge(s.missile, held, MISSILE_LOCK_TICKS, sure);
            }
        }
        for (const t of shownThreats(session.threats, tick)) {
            const track = session.interp.get(t.id);
            if (!track?.drawn || !track.pose.alive) continue;
            const since = session.threats.get(t.id)?.since ?? 0;
            s.threats.push({ id: t.id, name: track.name, x: track.pose.x, y: track.pose.y, progress: t.progress, locked: t.locked, since });
        }
        if (this.judged.candidateAt !== this.judgeTick(tick)) {
            this.judged.candidateAt = this.judgeTick(tick);
            this.judged.candidate = this.inCone(session, tick);
        }
        s.candidate = this.judged.candidate;
        return s;
    }

    /**
     * Our own shot, as we guess the server took it, until a snapshot past its tick says (#111). A
     * shot uses the lock up, but the snapshot that says so comes a round trip later: till then the
     * HUD would show the lock still charged, READY for a press that won't fire. So a press the HUD
     * shows as firing starts the lock again here at once, on the tick the server will fire it:
     * the lock's charge, or the tick the key went down if that is later.
     */
    private spent: { kind: LockKind; id: number; tick: number; until: number } | undefined;

    /** The lock as the server has it now, as far as we know: the snapshot's, or ours since started again. */
    private lockNow(snap: Snapshot): LockView {
        const sp = this.spent;
        if (!sp) return snap.lock;
        // The server has stepped the last tick the key was down, or the lock it was on is gone: its word is in,
        // either way. While the key is down the server may still fire (its cone a tick from ours), so we wait.
        if (sp.until <= snap.tick || sp.kind !== snap.lock.kind || sp.id !== snap.lock.id) {
            this.spent = undefined;
            return snap.lock;
        }
        if (sp.tick <= snap.lock.since) return snap.lock;
        this.guess.kind = sp.kind;
        this.guess.id = sp.id;
        this.guess.since = sp.tick;
        return this.guess;
    }
    private readonly guess: LockView = { kind: LockKind.None, id: 0, since: 0 };
    /** A key held on our charged lock while we judged it out of the cone, and the last tick it was (see `doubted`). */
    private doubt: { kind: LockKind; id: number; tick: number } | undefined;

    /** Whether the server may have fired on `lock` without our knowing: a doubt no snapshot has passed yet. */
    private doubted(snap: Snapshot, lock: { kind: LockKind; id: number }): boolean {
        const d = this.doubt;
        if (!d) return false;
        if (d.tick <= snap.tick || d.kind !== lock.kind || d.id !== lock.id) {
            this.doubt = undefined;
            return false;
        }
        return true;
    }
    private fireDown = Infinity;
    private launchDown = Infinity;

    /**
     * The shot's tick: once the lock has charged, the key is down (it went down on a frame between
     * ticks: the server has it from the next tick stepped) and the server has stepped past the
     * latest snapshot, which didn't have it (`known`). `tick` is now.
     */
    private spend(lock: LockView, need: number, known: number, tick: number): void {
        const down = need === MISSILE_LOCK_TICKS ? this.launchDown : this.fireDown;
        const at = Math.min(Math.floor(tick) + 1, Math.max(lock.since + need, down, known + 1));
        this.spent = { kind: lock.kind, id: lock.id, tick: at, until: Math.floor(tick) + 1 };
    }

    /** Our complete lock as last shown, to tell when it drops. */
    private held: { kind: LockKind; id: number } | undefined;

    /**
     * Whether a complete lock dropped with its target still there to lock (it left the cone or
     * the range, past the grace): LOST. Not when we killed it or it died (it is dead in the same
     * snapshot that drops the lock, or its rock is taken), it left or went out of view, we died
     * (handled before: `held` goes), or the lock went straight on to something else.
     */
    private lost(lock: ReturnType<typeof shownLock>, snap: Snapshot, field: AsteroidField): boolean {
        const held = this.held;
        this.held = lock?.locked ? { kind: lock.kind, id: lock.id } : undefined;
        if (!held || lock || !snap.you.alive) return false;
        if (held.kind === LockKind.Ship) return snap.others.some((o) => o.id === held.id && o.ship.alive);
        return held.id < field.count && !rockTaken(field, held.id, snap.tick);
    }

    /** Where our target is drawn: a ship at its interp pose, a rock at the predicted tick. */
    private targetAt(kind: LockKind, id: number, session: Session, field: AsteroidField, tick: number): Point | undefined {
        if (kind === LockKind.Ship) {
            const track = session.interp.get(id);
            return track?.drawn && track.pose.alive ? track.pose : undefined;
        }
        // The rock our bubble stopped is gone from our screen at the touch (#112): no reticle on it, though the
        // server holds the lock till the rock breaks and its grace runs out (and Q on it fires nothing).
        if (id >= field.count || id === session.predictor.state.rammed) return undefined;
        asteroidAt(field, id, tick, this.p);
        return this.p;
    }

    /** A ship's name: from its track, or from when we last saw it; '' if we never had one. */
    private nameOf(id: number, session: Session): string {
        return session.interp.get(id)?.name || this.names.get(id) || '';
    }

    /*
     * The cone, judged as the server judges it (#88), so FIRE and the bright cone show what it
     * would let us shoot. The server tests at each snapshot tick and a bolt goes on the latest test,
     * so the HUD tests on the first frame of each snapshot tick and holds that till the next one.
     * It tests our ship as stepped to that tick (the server's "now"; the drawn pose is a fraction
     * of a tick further on, under the keys held now), a ship where this screen draws it (the server
     * looks our view lag back for it), and a rock at that snapshot tick (rocks are where they are,
     * for both). Measured on the netsim (worker/test/hudcone.test.ts), a nose sweeping across the
     * cone's edge: FIRE disagrees with the test a press would get on 1.0% of frames at lag 0 and
     * 0.3% at 200 (9 to 10% for each frame from the drawn pose), each time with the target within
     * two ticks' flight of the edge.
     */

    /** The server's latest test at or before `tick`: the snapshot tick it falls in. */
    private judgeTick(tick: number): number {
        const t = Math.floor(tick);
        return t - (((t % SNAPSHOT_EVERY) + SNAPSHOT_EVERY) % SNAPSHOT_EVERY);
    }

    /** Whether our lock's target is in the cone, tested once per snapshot tick (see above). */
    private lockSeen(kind: LockKind, id: number, at: Point, session: Session, field: AsteroidField, tick: number): boolean {
        const j = this.judged, u = this.judgeTick(tick);
        if (j.lockAt !== u || j.kind !== kind || j.id !== id) {
            j.lockAt = u;
            j.kind = kind;
            j.id = id;
            j.lock = this.lockSees(kind, id, at, session, field, tick);
        }
        return j.lock;
    }

    /** The HUD's last test of the cone: the snapshot tick it was for, and what it found. */
    private readonly judged = { lockAt: NaN, kind: LockKind.None as LockKind, id: -1, lock: false, candidateAt: NaN, candidate: false };

    /** Whether our lock's target is in the cone: the ship as drawn (`at`), a rock at the snapshot tick. */
    private lockSees(kind: LockKind, id: number, at: Point, session: Session, field: AsteroidField, tick: number): boolean {
        const nose = this.aim(session, tick);
        if (kind === LockKind.Rock) {
            asteroidAt(field, id, this.judgeTick(tick), this.p);
            at = this.p;
        }
        return inLockRange(nose, at.x, at.y) && inArc(nose, at.x, at.y);
    }

    /**
     * Our nose as the server's lock rule takes it, a whole binary angle: as stepped on the first
     * frame of this snapshot tick, kept for the rest of it (a lock heard of later is still tested from there).
     */
    private aim(session: Session, tick: number): { x: number; y: number; angle: number } {
        const u = this.judgeTick(tick), nose = this.nose;
        if (this.noseAt !== u) {
            const s = session.predictor.state;
            this.noseAt = u;
            nose.x = s.x;
            nose.y = s.y;
            nose.angle = Math.round(s.angle) & 4095;
        }
        return nose;
    }
    private noseAt = NaN;

    /** Whether anything lockable is in the cone now: a ship that isn't protected, or a special rock inside the walls. */
    private inCone(session: Session, tick: number): boolean {
        const nose = this.aim(session, tick);
        for (const track of session.interp.values()) {
            const q = track.pose;
            if (track.drawn && q.alive && !q.shielded && inLockRange(nose, q.x, q.y) && inArc(nose, q.x, q.y)) return true;
        }
        this.candidate = false;
        this.tickNow = this.judgeTick(tick);
        asteroidsNear(this.index!, this.tickNow, nose.x, nose.y, LOCK_RANGE, this.visitRock);
        return this.candidate;
    }

    private readonly visitRock = (i: number, x: number, y: number): void => {
        if (this.candidate || !isSpecial(i) || !insideWalls(x, y)) return;
        if (rockTaken(this.index!.field, i, this.tickNow) || !inLockRange(this.nose, x, y) || !inArc(this.nose, x, y)) return;
        this.candidate = true;
    };
    private tickNow = 0;

    /**
     * What killed us on `tick`: the server's word if it has come, else a bolt landing then, else a
     * missile prediction ran into us the tick before (its Pierce lands on this one), else a rock. A
     * predicted missile death once read YOU HIT A ROCK until the server's Died came (#80).
     */
    private deathAt(tick: number, session: Session): HudDeath {
        if (this.died && Math.abs(this.died.tick - tick) <= 2) {
            // A killer who left, or whom we never saw, has no name: the death screen then says only what hit us.
            const { cause, killer } = this.died;
            const by = killer ? this.nameOf(killer, session) || (this.lastHit ? this.nameOf(this.lastHit.shooter, session) : '') : '';
            return { cause, killer: by };
        }
        if (this.lastHit && Math.abs(this.lastHit.landTick - tick) <= 1) return { cause: 'bolt', killer: this.nameOf(this.lastHit.shooter, session) };
        const shooter = session.predictor.pierceAt(tick - 1);
        if (shooter) return { cause: 'missile', killer: this.nameOf(shooter, session) };
        return { cause: 'rock', killer: '' };
    }
}

/** A weapon's charge from a lock held `held` ticks (undefined: no lock it can use) of the `need` it takes. */
function charge(w: HudWeapon, held: number | undefined, need: number, inCone: boolean): void {
    if (held === undefined) {
        w.charge = 0;
        w.left = Infinity;
        w.ready = false;
        return;
    }
    w.charge = Math.max(0, Math.min(1, held / need));
    w.left = Math.max(0, (need - held) / TICK_RATE);
    w.ready = w.left <= 0 && inCone;
}

/** Why a press of weapon `w` fires nothing, if it doesn't: `LOCKING 1.2` (the seconds of lock left, rounded up) or NO LOCK. */
function why(s: HudState, w: HudWeapon, nowMs: number): void {
    if (w.ready) return;
    if (w.left > 0 && w.left !== Infinity) return locking(s, w.left, nowMs);
    addNote(s, 'NO LOCK', PALETTE.mid, nowMs);
}

/** `LOCKING 1.2` in the feedback slot, the seconds rounded up: a new one takes the place of the last, so mashing doesn't stack them. */
function locking(s: HudState, left: number, nowMs: number): void {
    for (let i = s.notes.length - 1; i >= 0; i--) if (s.notes[i].text.startsWith('LOCKING')) s.notes.splice(i, 1);
    addNote(s, `LOCKING ${(Math.ceil(left * 10 - 1e-6) / 10).toFixed(1)}`, PALETTE.mid, nowMs);
}
