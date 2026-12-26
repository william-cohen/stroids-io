import type { Graphics } from 'pixi.js';

/** Stars to a screen pixel, for each of the three sizes: the sky is as thick on a phone as on a 4K screen. */
const STARS_PER_PX = 0.000045;

/**
 * How much of the camera's movement a star of each size shares, so the big ones slip past the
 * screen fastest. A star goes along with the camera by this much; the rest of the move is the
 * star going by.
 */
const FOLLOW = [0, 0.5, 0.5 * 0.66, 0.5 * 0.33];

/**
 * A star is a spot in the camera's view, a fraction across and down it, so no window size, zoom or
 * jump can leave part of the view without stars: they wrap round the view's edges, out of sight.
 * They are drawn in the world's coordinates, in the camera, at a size that stays 1 to 3 screen px.
 */
class Star {
    private static maxX: number;
    private static maxY: number;
    private static centerX = 0;
    private static centerY = 0;
    private static width = 1;
    private static height = 1;
    private static scale = 1;
    /** How far the camera moved since the last `setView`. */
    private static moveX = 0;
    private static moveY = 0;
    private static placed = false;

    /** The world's size: no star is drawn outside it. */
    public static setMaxBounds(x: number, y: number): void {
        Star.maxX = x;
        Star.maxY = y;
    }

    /** Once a frame, before the stars update: the world rectangle the camera shows, and its zoom. */
    public static setView(centerX: number, centerY: number, width: number, height: number, scale: number): void {
        Star.moveX = Star.placed ? centerX - Star.centerX : 0;
        Star.moveY = Star.placed ? centerY - Star.centerY : 0;
        Star.placed = true;
        Star.centerX = centerX;
        Star.centerY = centerY;
        Star.width = width;
        Star.height = height;
        Star.scale = scale;
    }

    /** Across and down the view, 0 to 1. */
    private u = Math.random();
    private v = Math.random();
    private readonly size: number;

    constructor(size: number) {
        this.size = size;
    }

    update(): void {
        const slip = 1 - FOLLOW[this.size];
        this.u = wrap(this.u - (slip * Star.moveX) / Star.width);
        this.v = wrap(this.v - (slip * Star.moveY) / Star.height);
    }

    draw(g: Graphics): void {
        const x = Star.centerX - Star.width / 2 + this.u * Star.width;
        const y = Star.centerY - Star.height / 2 + this.v * Star.height;
        if (x < 0 || x > Star.maxX || y < 0 || y > Star.maxY) return;
        const side = this.size / Star.scale;
        g.rect(x, y, side, side);
    }
}

/** Into [0, 1), however far out. */
function wrap(t: number): number {
    return t - Math.floor(t);
}

/** Make `stars` the right number for a window this big: one of each size per `STARS_PER_PX` of its area. */
export function fitSky(stars: Star[], width: number, height: number): void {
    const want = Math.round(width * height * STARS_PER_PX) * 3;
    while (stars.length < want) stars.push(new Star(3), new Star(2), new Star(1));
    stars.length = want;
}

export default Star;
