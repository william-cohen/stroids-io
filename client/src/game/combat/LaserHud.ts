import { Text, TextStyle, type Container } from 'pixi.js';
import { LockKind, TICK_RATE, hitChance, isLocked, makeNearIndex, rocksInTheWay, type AsteroidField, type LockView, type NearIndex, type Point } from '@stroids/shared';
import { FONT, SIZE } from '../font';

/**
 * The laser's cooldown and the chance to hit what we are locked on, as one line of text. Plain and
 * easy to delete: the new HUD (#83) replaces it.
 */
export class LaserHud {
    private readonly text: Text;
    private index: NearIndex | undefined;
    private readonly way: number[] = [];
    /** What it shows, for scripts. */
    shown = '';

    constructor(gui: Container, x: number, y: number) {
        this.text = new Text({ text: '', style: new TextStyle({ fontFamily: FONT, fontSize: SIZE.leader, fill: 0x60f0ff }) });
        this.text.anchor.set(0, 1);
        this.text.position.set(x, y);
        gui.addChild(this.text);
    }

    clear(): void {
        this.text.text = this.shown = '';
    }

    /**
     * `tick` is the predicted tick; `laserReady` from the latest snapshot. With a complete lock, the
     * chance a bolt fired now hits, counting the rocks between our ship and the target as drawn.
     */
    draw(own: Point & { alive: boolean }, lock: LockView, laserReady: number, target: Point | undefined, field: AsteroidField, tick: number, missile = ''): void {
        if (!own.alive) return this.clear();
        const left = (laserReady - tick) / TICK_RATE;
        let line = left > 0 ? `LASER ${left.toFixed(1)}s` : 'LASER READY';
        if (lock.kind !== LockKind.None && isLocked(lock.since, tick) && target) {
            if (this.index?.field !== field) this.index = makeNearIndex(field);
            const n = rocksInTheWay(this.index, tick, own.x, own.y, target.x, target.y, this.way, lock.kind === LockKind.Rock ? lock.id : -1);
            line += `   HIT ${Math.round(hitChance(n) * 100)}%`;
        }
        line += missile;
        if (line !== this.shown) this.text.text = this.shown = line;
    }
}
