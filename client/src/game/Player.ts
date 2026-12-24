import type { Spritesheet } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import type { Pose } from '../predict/Predictor';
import { makeShipSprite, poseShipSprite, shieldAlpha } from './shipSprite';

/** The local ship's sprite. Where it is comes from the Predictor; this only draws it. */
class Player {
    private readonly sprite;
    private x = 0;
    private y = 0;
    /** Movement since the last frame, for the star parallax. */
    private dx = 0;
    private dy = 0;

    constructor(sheet: Spritesheet) {
        this.sprite = makeShipSprite(sheet);
    }

    draw(pose: Pose): void {
        this.dx = pose.x - this.x;
        this.dy = pose.y - this.y;
        this.x = pose.x;
        this.y = pose.y;
        poseShipSprite(this.sprite, pose.x, pose.y, pose.angle, pose.thrusting);
        // Dead: hidden, but still where it died, so the camera (which follows it) waits there.
        this.sprite.visible = pose.alive;
        this.sprite.alpha = shieldAlpha(pose.shielded, performance.now(), pose.lingering === true);
    }

    /** Radians, as drawn (for the input latency probe). */
    getRotation(): number {
        return this.sprite.rotation;
    }

    getX(): number { return this.x; }
    getY(): number { return this.y; }
    getVX(): number { return this.dx; }
    getVY(): number { return this.dy; }

    insertInto(camera: Viewport): void {
        camera.addChild(this.sprite);
        camera.follow(this.sprite);
    }
}

export default Player;
