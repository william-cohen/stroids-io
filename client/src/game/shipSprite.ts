import * as PIXI from 'pixi.js';
import { angleToRadians } from '@stroids/shared';

/** The ship sprite: frame 0 idle, frames 1-2 the thrust flame. */
export function makeShipSprite(): PIXI.extras.AnimatedSprite {
    const textures = PIXI.loader.resources['assets/spritesheet.json'].textures!;
    const sprite = new PIXI.extras.AnimatedSprite([textures['player.png'], textures['playerT.png'], textures['playerT2.png']]);
    sprite.anchor.set(0.5);
    sprite.animationSpeed = 0.2;
    sprite.onLoop = () => sprite.gotoAndPlay(1);
    return sprite;
}

/**
 * A protected (just spawned) ship blinks: half the time faint, half nearly solid. Once the
 * first thrust has come (`lingering`) it blinks more than twice as fast, so you can see the
 * shield is about to end.
 */
export function shieldAlpha(shielded: boolean, nowMs: number, lingering = false): number {
    if (!shielded) return 1;
    return Math.floor(nowMs / (lingering ? 60 : 150)) % 2 ? 0.25 : 0.75;
}

/** Place a ship sprite. `angle` is in binary units (may be fractional). */
export function poseShipSprite(sprite: PIXI.extras.AnimatedSprite, x: number, y: number, angle: number, thrusting: boolean): void {
    sprite.x = x;
    sprite.y = y;
    sprite.rotation = angleToRadians(angle) + Math.PI / 2;
    if (!thrusting) sprite.gotoAndStop(0);
    else if (!sprite.playing) sprite.gotoAndPlay(1);
}
