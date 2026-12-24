import { Graphics, type Container } from 'pixi.js';

const LIFE_MS = 900;
const SHARDS = 10;

/** A ship blowing up: a ring and shards flying out, fading over LIFE_MS. Only for looks. */
class Explosion {
    private readonly g = new Graphics();
    private age = 0;
    private readonly dirs: number[] = [];

    constructor(private readonly container: Container, x: number, y: number, seed: number) {
        this.g.x = x;
        this.g.y = y;
        for (let i = 0; i < SHARDS; i++) this.dirs.push(((i + ((seed * 0.618) % 1)) / SHARDS) * Math.PI * 2);
        container.addChild(this.g);
        this.draw();
    }

    /** Advance by `dtMs`; false once it has finished (and removed itself). */
    update(dtMs: number): boolean {
        this.age += dtMs;
        if (this.age >= LIFE_MS) {
            this.destroy();
            return false;
        }
        this.draw();
        return true;
    }

    destroy(): void {
        this.container.removeChild(this.g);
        this.g.destroy();
    }

    private draw(): void {
        const u = this.age / LIFE_MS;
        const fade = 1 - u;
        const r = 10 + 70 * Math.sqrt(u);
        const g = this.g;
        g.clear();
        g.circle(0, 0, r).stroke({ width: 3, color: 0xffaa33, alpha: fade });
        for (const a of this.dirs) {
            const c = Math.cos(a);
            const s = Math.sin(a);
            g.moveTo(c * r * 0.7, s * r * 0.7);
            g.lineTo(c * (r * 0.7 + 12), s * (r * 0.7 + 12));
        }
        g.stroke({ width: 2, color: 0xffffff, alpha: fade });
    }
}

export default Explosion;
