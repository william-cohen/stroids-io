import { TICK_MS } from '@stroids/shared';

/** Netcode numbers behind `?debug`, as plain DOM text over the canvas. */
export interface DebugStats {
    rttMs: number;
    inputLead: number;
    lastLead: number;
    clockRate: number;
    tick: number;
    reconcileError: number;
    maxReconcileError: number;
    /** The same for the angle, in degrees: a mispredicted turn shows here, not in the distance. */
    reconcileAngle: number;
    maxReconcileAngle: number;
    corrections: number;
    renderOffset: number;
    bytesInPerSec: number;
    bytesOutPerSec: number;
    /** Messages sent a second: inputs go only when the keys change (at most 15/s, at least every 2 s). */
    messagesOutPerSec: number;
    lateInputs: number;
    resyncs: number;
    /** Frames from a turn key going down to the ship drawn rotated (0 = drawn rotated by the first frame to see the key). */
    turnLatencyFrames: number | null;
    fps: number;
    shipsInView: number;
    /** Fewest snapshots buffered ahead of the interpolation time, across ships in view. */
    interpDepth: number;
    /** Frames a ship ran out of snapshots (extrapolation); should stay 0. */
    held: number;
    /** How many ticks behind the snapshot stream other ships are drawn (it adapts), the worst lateness it is covering, and the draw clock's speed. */
    interpDelay: number;
    jitter: number;
    interpRate: number;
}

export default class DebugOverlay {
    private readonly el = document.createElement('pre');

    constructor() {
        Object.assign(this.el.style, {
            position: 'fixed', left: '8px', bottom: '8px', margin: '0', padding: '6px 8px',
            font: '12px/1.35 ui-monospace, Menlo, monospace', color: '#9f9', background: 'rgba(0,0,0,0.7)',
            pointerEvents: 'none', zIndex: '10', textAlign: 'left',
        });
        document.body.appendChild(this.el);
    }

    show(s: DebugStats): void {
        this.el.textContent = [
            `rtt          ${s.rttMs.toFixed(0)} ms`,
            `input lead   ${s.inputLead.toFixed(2)} ticks (last ${s.lastLead})`,
            `clock rate   ${((s.clockRate - 1) * 100).toFixed(1)}%   tick ${s.tick.toFixed(1)}`,
            `reconcile    ${s.reconcileError.toFixed(3)} u (max ${s.maxReconcileError.toFixed(3)}, ${s.corrections} fixes)   angle ${s.reconcileAngle.toFixed(1)}° (max ${s.maxReconcileAngle.toFixed(1)}°)`,
            `smoothing    ${s.renderOffset.toFixed(2)} u left`,
            `ships       ${s.shipsInView} in view   buffer ${s.interpDepth} snapshots   extrapolated ${s.held}`,
            `draw delay   ${s.interpDelay.toFixed(2)} ticks (${(s.interpDelay * TICK_MS).toFixed(0)} ms)   jitter ${s.jitter.toFixed(2)} ticks   rate ${((s.interpRate - 1) * 100).toFixed(1)}%`,
            `late inputs  ${s.lateInputs}   resyncs ${s.resyncs}`,
            `bytes/s      in ${s.bytesInPerSec.toFixed(0)}  out ${s.bytesOutPerSec.toFixed(0)}`,
            `msgs/s out   ${s.messagesOutPerSec.toFixed(1)}`,
            `turn lag     ${s.turnLatencyFrames ?? '-'}   fps ${s.fps.toFixed(0)}`,
        ].join('\n');
    }
}
