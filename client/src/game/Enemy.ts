import type { Spritesheet } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import type { Track } from '../interp/Interpolator';
import { makeShipSprite, poseShipSprite, shieldAlpha } from './shipSprite';

/**
 * Another player's ship on screen, posed from an interpolated track. Where the ship is and
 * whether it still exists is the Interpolator's call; its name tag is the HUD's (hud/Board.ts).
 */
class Enemy {
    private readonly sprite;

    constructor(readonly track: Track, sheet: Spritesheet) {
        this.sprite = makeShipSprite(sheet);
        this.sprite.visible = false;
    }

    /** Pose from the track, or hide until its first snapshot is reached. */
    draw(): void {
        const { drawn, pose } = this.track;
        const shown = drawn && pose.alive;
        this.sprite.visible = shown;
        if (!shown) return;
        poseShipSprite(this.sprite, pose.x, pose.y, pose.angle, pose.thrusting);
        this.sprite.alpha = shieldAlpha(pose.shielded, performance.now(), pose.shieldLinger > 0);
    }

    insertInto(camera: Viewport): void {
        camera.addChild(this.sprite);
    }

    removeFrom(camera: Viewport): void {
        camera.removeChild(this.sprite);
        this.sprite.destroy();
    }
}

export default Enemy;
