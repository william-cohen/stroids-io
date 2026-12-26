import { Container, Sprite, Texture, type Spritesheet } from 'pixi.js';
import { MAX_NEAR_RADIUS, asteroidsNear, isSpecial, makeNearIndex, type AsteroidField as Field } from '@stroids/shared';

const TEXTURES = ['rock1.png', 'rock2.png', 'rock3.png'];
const TAU = Math.PI * 2;
import { PALETTE } from './hud/palette';

/**
 * Special rocks (lockable, they leave a drop) glow the green of the things that are good for you
 * (#98): the body tinted toward it, the same art added on top in the green so it stays bright, a
 * soft glow behind, and a broken ring round it, so it reads by shape as well as by colour.
 */
const SPECIAL_TINT = PALETTE.specialTint;
/** The glow reaches this far past the rock's edge, and is this opaque at the edge. */
const GLOW_REACH = 28;
const GLOW_EDGE_ALPHA = 1;
/** How strongly the green copy of the art is added over the tinted rock. */
export const SPECIAL_LIT = 0.9;

/**
 * One glow for every special rock: a smooth radial falloff from the rock's edge to GLOW_REACH
 * beyond it, white (tinted when drawn). Made once, on a canvas, at twice the size it is drawn.
 */
let glowTexture: Texture | undefined;
function glowFor(r: number): Texture {
    if (glowTexture) return glowTexture;
    const R = r + GLOW_REACH, px = Math.ceil(R * 2) * 2;
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const ctx = c.getContext('2d')!;
    const grad = ctx.createRadialGradient(px / 2, px / 2, 0, px / 2, px / 2, px / 2);
    // Flat inside the rock, then (1 - u)² out to the reach: no rings.
    for (let i = 0; i <= 16; i++) {
        const d = (i / 16) * R, u = Math.max(0, (d - r) / GLOW_REACH);
        grad.addColorStop(d / R, `rgba(255,255,255,${GLOW_EDGE_ALPHA * (1 - u) * (1 - u)})`);
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, px, px);
    // The ring: four arcs 9 units out from the rock's edge, with gaps (drawn at twice the size).
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    for (let i = 0; i < 4; i++) {
        ctx.beginPath();
        ctx.arc(px / 2, px / 2, (r + 9) * 2, (i * Math.PI) / 2 + 0.25, (i * Math.PI) / 2 + Math.PI / 2 - 0.25);
        ctx.stroke();
    }
    glowTexture = Texture.from(c);
    return glowTexture;
}

/**
 * Make `rock` a special rock: tint it, put its glow in `glows` (under every rock) and its bright
 * overlay in `over`. Returns the two, to move with the rock.
 */
export function specialRock(rock: Sprite, r: number, glows: Container, over: Container): { glow: Sprite; lit: Sprite } {
    rock.tint = SPECIAL_TINT;
    const glow = new Sprite(glowFor(r));
    glow.anchor.set(0.5);
    glow.scale.set(0.5);
    glow.tint = PALETTE.mine;
    glows.addChild(glow);
    const lit = new Sprite(rock.texture);
    lit.anchor.set(0.5);
    lit.tint = PALETTE.mine;
    lit.blendMode = 'add';
    lit.alpha = SPECIAL_LIT;
    over.addChild(lit);
    return { glow, lit };
}

/** The part of a pixi-viewport the field needs. */
interface Camera {
    readonly center: { x: number; y: number };
    readonly worldScreenWidth: number;
    readonly worldScreenHeight: number;
}

/** How opaque a rock at world (x, y) of radius r is drawn (the HUD fades rocks behind its text). */
export type RockAlpha = (x: number, y: number, r: number) => number;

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
    /** A special rock's glow and ring (behind every rock) and its bright overlay. */
    private readonly glows: Array<{ glow: Sprite; lit: Sprite } | undefined>;
    private readonly glowLayer = new Container();
    private alphaAt: RockAlpha | undefined;
    private breathe = 1;
    /** Whether each rock was drawn last frame / is drawn this frame. */
    private shown: Uint8Array;
    private seen: Uint8Array;
    private tick = 0;
    private hidden = -1;

    /** `field` is the Session's, built from the server's Welcome. */
    constructor(private readonly container: Container, private readonly sheet: Spritesheet, readonly field: Field) {
        this.near = makeNearIndex(this.field);
        this.sprites = new Array(this.field.count);
        this.glows = new Array(this.field.count);
        this.container.addChildAt(this.glowLayer, 0);
        this.shown = new Uint8Array(this.field.count);
        this.seen = new Uint8Array(this.field.count);
    }

    /** Remove every sprite (the world changed). */
    destroy(): void {
        for (const s of this.sprites) if (s) this.container.removeChild(s);
        for (const g of this.glows) if (g) this.container.removeChild(g.lit);
        this.container.removeChild(this.glowLayer);
    }

    /**
     * Show the rocks on screen in `camera` as they are at `tick`, but `hidden`: the rock our own bubble
     * stopped (#112), shattered on our screen at once though the field has it whole until its break.
     */
    update(tick: number, camera: Camera, alphaAt?: RockAlpha, nowMs = performance.now(), hidden = -1): void {
        this.tick = tick;
        this.hidden = hidden;
        this.alphaAt = alphaAt;
        // The glow breathes ±12% once a second.
        this.breathe = 0.88 + 0.12 * Math.sin((nowMs / 1000) * TAU);
        this.seen.fill(0);
        // A circle round the screen: a few extra rocks are drawn off screen, none are missed.
        const radius = Math.hypot(camera.worldScreenWidth, camera.worldScreenHeight) / 2 + 30;
        const { x, y } = camera.center;
        asteroidsNear(this.near, tick, x, y, Math.min(radius, MAX_NEAR_RADIUS), this.place);

        for (let i = 0; i < this.field.count; i++) {
            if (this.shown[i] && !this.seen[i]) {
                this.sprites[i]!.visible = false;
                const g = this.glows[i];
                if (g) g.glow.visible = g.lit.visible = false;
            }
        }
        [this.shown, this.seen] = [this.seen, this.shown];
    }

    /** Created once, so querying the field allocates nothing. */
    private readonly place = (i: number, x: number, y: number): void => {
        if (i === this.hidden) return;
        let sprite = this.sprites[i];
        if (!sprite) {
            // Size class and so art come from the index, as in the 2019 server.
            sprite = new Sprite(this.sheet.textures[TEXTURES[i % 3]]);
            sprite.anchor.set(0.5);
            this.container.addChild(sprite);
            this.sprites[i] = sprite;
            if (isSpecial(i)) this.glows[i] = specialRock(sprite, this.field.radius[i], this.glowLayer, this.container);
        }
        sprite.visible = true;
        sprite.x = x;
        sprite.y = y;
        // Spin is only for looks, so the client's own float math is fine here.
        sprite.rotation = (this.field.spin[i] * this.tick) % TAU;
        const a = this.alphaAt ? this.alphaAt(x, y, this.field.radius[i]) : 1;
        sprite.alpha = a;
        const g = this.glows[i];
        if (g) {
            g.glow.visible = g.lit.visible = true;
            g.glow.position.set(x, y);
            g.glow.alpha = this.breathe * a;
            g.lit.position.set(x, y);
            g.lit.rotation = sprite.rotation;
            g.lit.alpha = SPECIAL_LIT * a;
        }
        this.seen[i] = 1;
    };
}

export default AsteroidField;
