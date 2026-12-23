import type { ShipState } from '@stroids/shared';
import { makeShipSprite, poseShipSprite } from './shipSprite';

/**
 * Another player's ship, drawn naively at its latest snapshot position.
 * #37 replaces this with interpolation (and adds names).
 */
class Enemy {
    private readonly sprite = makeShipSprite();

    constructor(readonly id: number) {}

    draw(s: ShipState): void {
        poseShipSprite(this.sprite, s.x, s.y, s.angle, s.thrusting);
    }

    insertInto(camera: Viewport): void {
        camera.addChild(this.sprite);
    }

    removeFrom(camera: Viewport): void {
        camera.removeChild(this.sprite);
    }
}

export default Enemy;
