/** The last `size` numbers pushed, for percentiles on request (load test stats). Pushing costs one store. */
export class Samples {
    private readonly buf: Float64Array;
    private n = 0;

    constructor(readonly size: number) {
        this.buf = new Float64Array(size);
    }

    push(v: number): void {
        this.buf[this.n++ % this.size] = v;
    }

    /** p50, p99, max and mean of the newest `count` samples (all there are, if fewer); zeros when empty. */
    summary(count = this.size): Summary {
        const len = Math.min(count, this.size, this.n);
        if (len === 0) return { n: 0, p50: 0, p99: 0, max: 0, mean: 0 };
        const out = new Float64Array(len);
        let sum = 0;
        for (let i = 0; i < len; i++) {
            const v = this.buf[(this.n - 1 - i) % this.size];
            out[i] = v;
            sum += v;
        }
        out.sort();
        const at = (q: number) => out[Math.min(len - 1, Math.floor(q * len))];
        return { n: len, p50: at(0.5), p99: at(0.99), max: out[len - 1], mean: sum / len };
    }
}

export interface Summary { n: number; p50: number; p99: number; max: number; mean: number }
