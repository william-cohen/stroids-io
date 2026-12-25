import { Sprite, type Container, type Spritesheet } from 'pixi.js';
import { MAX_NEAR_RADIUS, asteroidsNear, isSpecial, makeNearIndex, type AsteroidField as Field } from '@stroids/shared';

const TEXTURES = ['rock1.png', 'rock2.png', 'rock3.png'];
const TAU = Math.PI * 2;
/** Special rocks (lockable, and later they leave a drop) in a colour that stands out. Plain until #73. */
const SPECIAL_TINT = 0x40ffc0;

/** The part of a pixi-viewport the field needs. */
interface Camera {
    readonly center: { x: number; y: number };
    readonly worldScreenWidth: number;
    readonly worldScreenHeight: number;
}

/**
 * Draws the asteroids you can see. They are never sent by the server: each frame this asks the
 * shared field (`asteroidsNear`) for the rocks in view at the current tick, so every client
 * agrees, and one sprite per rock is made the first time it comes into view and reused after.
 * It draws the Session's own field, so a broken rock (which that field knows of) isn't drawn.
 */
class AsteroidField {
    /** This drawing code's own index, so it never fights prediction or the server over the cells. */
    private readonly near;
    private readonly sprites: Array<Sprite | undefined>;
    /** Whether each rock was drawn last frame / is drawn this frame. */
    private shown: Uint8Array;
    private seen: Uint8Array;
    private tick = 0;

    /** `field` is the Session's, built from the server's Welcome. */
    constructor(private readonly container: Container, private readonly sheet: Spritesheet, readonly field: Field) {
        this.near = makeNearIndex(this.field);
        this.sprites = new Array(this.field.count);
        this.shown = new Uint8Array(this.field.count);
        this.seen = new Uint8Array(this.field.count);
    }

    /** Remove every sprite (the world changed). */
    destroy(): void {
        for (const s of this.sprites) if (s) this.container.removeChild(s);
    }

    /** Show the rocks on screen in `camera` as they are at `tick`. */
    update(tick: number, camera: Camera): void {
        this.tick = tick;
        this.seen.fill(0);
        // A circle round the screen: a few extra rocks are drawn off screen, none are missed.
        const radius = Math.hypot(camera.worldScreenWidth, camera.worldScreenHeight) / 2 + 30;
        const { x, y } = camera.center;
        asteroidsNear(this.near, tick, x, y, Math.min(radius, MAX_NEAR_RADIUS), this.place);

        for (let i = 0; i < this.field.count; i++) {
            if (this.shown[i] && !this.seen[i]) this.sprites[i]!.visible = false;
        }
        [this.shown, this.seen] = [this.seen, this.shown];
    }

    /** Created once, so querying the field allocates nothing. */
    private readonly place = (i: number, x: number, y: number): void => {
        let sprite = this.sprites[i];
        if (!sprite) {
            // Size class and so art come from the index, as in the 2019 server.
            sprite = new Sprite(this.sheet.textures[TEXTURES[i % 3]]);
            sprite.anchor.set(0.5);
            if (isSpecial(i)) sprite.tint = SPECIAL_TINT;
            this.container.addChild(sprite);
            this.sprites[i] = sprite;
        }
        sprite.visible = true;
        sprite.x = x;
        sprite.y = y;
        // Spin is only for looks, so the client's own float math is fine here.
        sprite.rotation = (this.field.spin[i] * this.tick) % TAU;
        this.seen[i] = 1;
    };
}

export default AsteroidField;
