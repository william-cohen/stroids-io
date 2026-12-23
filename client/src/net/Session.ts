import { NO_INPUT_LEAD, type Enter, type InputBits, type Leave, type Snapshot, type Welcome } from '@stroids/shared';
import { Interpolator } from '../interp/Interpolator';
import { ServerClock } from './ServerClock';
import { Predictor, type Pose } from '../predict/Predictor';

/** Further behind than this (a background tab) and prediction restarts from the server. */
const MAX_CATCH_UP_TICKS = 30;

/**
 * One connection's netcode, without the socket or the screen: the server clock, the
 * local ship's prediction and their counters. Game.ts feeds it messages and frames;
 * tests drive the same object against the real World over a simulated network.
 */
export class Session {
    readonly clock = new ServerClock();
    readonly predictor: Predictor;
    /** The other ships in view, drawn behind the clock's interp tick. */
    readonly interp = new Interpolator();
    welcome: Welcome | undefined;
    latest: Snapshot | undefined;
    lateInputs = 0;
    lastLead = 0;
    maxError = 0;

    constructor(send: (seq: number, tick: number, bits: InputBits) => void) {
        this.predictor = new Predictor(send);
    }

    onWelcome(w: Welcome, helloRttMs: number, nowMs: number): void {
        this.welcome = w;
        this.clock.start(w.tick, helloRttMs, nowMs);
    }

    onEnter(e: Enter): void {
        if (this.welcome) this.interp.enter(e.id, e.name);
    }

    onLeave(l: Leave): void {
        this.interp.leave(l.id);
    }

    onSnapshot(snap: Snapshot, nowMs: number): void {
        if (!this.welcome) return;
        this.latest = snap;
        for (const o of snap.others) this.interp.add(o.id, snap.tick, o.ship);
        if (snap.inputLead !== NO_INPUT_LEAD) {
            this.lastLead = snap.inputLead;
            if (snap.inputLead <= 0) this.lateInputs++;
        }
        const before = this.clock.tick;
        if (this.clock.onSnapshot(snap, this.predictor.seq, nowMs)) {
            // Jumped back: inputs sent for ticks past the new clock were most likely
            // dropped as too early, so send those ticks again.
            if (this.clock.tick < before) this.predictor.unsendAfter(Math.floor(this.clock.tick));
            this.predictor.reset(snap);
        } else {
            this.predictor.onSnapshot(snap);
        }
        this.maxError = Math.max(this.maxError, this.predictor.lastError);
    }

    /**
     * One animation frame at `nowMs` (`dtMs` since the last one) under `bits`. Fills
     * `pose`; returns false until the first snapshot.
     */
    frame(nowMs: number, dtMs: number, bits: InputBits, pose: Pose): boolean {
        if (!this.latest) return false;
        const { clock, predictor } = this;
        clock.advanceTo(nowMs);
        this.interp.update(clock.interpTick(nowMs));
        const target = Math.floor(clock.tick);
        if (!predictor.started || target - predictor.tick > MAX_CATCH_UP_TICKS) predictor.reset(this.latest);
        predictor.advanceTo(target, bits);
        predictor.pose(clock.tick - target, bits, dtMs, pose);
        return true;
    }
}
