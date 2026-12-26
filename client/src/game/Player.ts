import type { Spritesheet } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import type { Pose } from '../predict/Predictor';
import { makeShipSprite, poseShipSprite, shieldAlpha } from './shipSprite';

/** The local ship's sprite. Where it is comes from the Predictor; this only draws it. */
class Player {
    private readonly sprite;

    constructor(sheet: Spritesheet) {
        this.sprite = makeShipSprite(sheet);
    }

    draw(pose: Pose): void {
        poseShipSprite(this.sprite, pose.x, pose.y, pose.angle, pose.thrusting);
        // Dead: hidden, but still where it died, so the camera (which follows it) waits there.
        this.sprite.visible = pose.alive;
        this.sprite.alpha = shieldAlpha(pose.shielded, performance.now(), pose.lingering === true);
    }

    /** Radians, as drawn (for the input latency probe). */
    getRotation(): number {
        return this.sprite.rotation;
    }

    insertInto(camera: Viewport): void {
        camera.addChild(this.sprite);
        camera.follow(this.sprite);
    }
}

export default Player;
