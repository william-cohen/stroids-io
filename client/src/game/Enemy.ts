import { Text, TextStyle, type Spritesheet } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import type { Track } from '../interp/Interpolator';
import { makeShipSprite, poseShipSprite, shieldAlpha } from './shipSprite';
import { FONT, SIZE } from './font';

const NAME_STYLE = new TextStyle({ fontFamily: FONT, fontSize: SIZE.enemy, fill: 'white', align: 'center' });
/** The name floats this far below the ship's centre. */
const NAME_OFFSET = 34;

/**
 * Another player's ship on screen: a sprite and its name, posed from an interpolated
 * track. Where the ship is and whether it still exists is the Interpolator's call.
 */
class Enemy {
    private readonly sprite;
    private readonly label: Text;

    constructor(readonly track: Track, sheet: Spritesheet) {
        this.sprite = makeShipSprite(sheet);
        this.label = new Text({ text: track.name, style: NAME_STYLE });
        this.label.anchor.set(0.5, 0);
        this.sprite.visible = this.label.visible = false;
    }

    /** Pose from the track, or hide until its first snapshot is reached. */
    draw(): void {
        const { drawn, pose } = this.track;
        const shown = drawn && pose.alive;
        this.sprite.visible = this.label.visible = shown;
        if (!shown) return;
        poseShipSprite(this.sprite, pose.x, pose.y, pose.angle, pose.thrusting);
        this.sprite.alpha = shieldAlpha(pose.shielded, performance.now(), pose.shieldLinger > 0);
        this.label.x = pose.x;
        this.label.y = pose.y + NAME_OFFSET;
    }

    insertInto(camera: Viewport): void {
        camera.addChild(this.sprite);
        camera.addChild(this.label);
    }

    removeFrom(camera: Viewport): void {
        camera.removeChild(this.sprite);
        camera.removeChild(this.label);
        this.sprite.destroy();
        this.label.destroy();
    }
}

export default Enemy;
