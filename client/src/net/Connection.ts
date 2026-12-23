/** Simulated network conditions, from `?lag=<ms>&jitter=<ms>`. */
export interface LagOptions {
    /** Added round-trip time: half is added to each direction. */
    lagMs: number;
    /** Each direction's delay varies by up to ±jitterMs/2 (order is kept). */
    jitterMs: number;
}

export function lagFromQuery(search: string): LagOptions {
    const q = new URLSearchParams(search);
    const num = (k: string) => Math.max(0, Number(q.get(k)) || 0);
    return { lagMs: num('lag'), jitterMs: num('jitter') };
}

/** The game socket: binary frames to same-origin /ws, with an optional lag simulator. */
export class Connection {
    bytesIn = 0;
    bytesOut = 0;
    onOpen: () => void = () => {};
    onMessage: (data: ArrayBuffer) => void = () => {};
    onClose: () => void = () => {};

    private readonly ws: WebSocket;
    /** Last scheduled delivery time per direction, so jitter never reorders frames. */
    private lastIn = 0;
    private lastOut = 0;

    constructor(url: string, private readonly lag: LagOptions) {
        this.ws = new WebSocket(url);
        this.ws.binaryType = 'arraybuffer';
        this.ws.onopen = () => this.onOpen();
        this.ws.onclose = () => this.onClose();
        this.ws.onmessage = (e) => {
            const data = e.data;
            if (!(data instanceof ArrayBuffer)) return;
            this.bytesIn += data.byteLength;
            this.lastIn = this.delay(this.lastIn, () => this.onMessage(data));
        };
    }

    static sameOrigin(lag: LagOptions): Connection {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return new Connection(`${proto}//${location.host}/ws`, lag);
    }

    send(data: ArrayBuffer): void {
        this.bytesOut += data.byteLength;
        this.lastOut = this.delay(this.lastOut, () => {
            if (this.ws.readyState === WebSocket.OPEN) this.ws.send(data);
        });
    }

    close(): void {
        this.onClose = () => {};
        this.ws.close();
    }

    private delay(last: number, run: () => void): number {
        const { lagMs, jitterMs } = this.lag;
        if (lagMs === 0 && jitterMs === 0) {
            run();
            return 0;
        }
        const now = performance.now();
        const at = Math.max(last, now + Math.max(0, lagMs / 2 + (Math.random() - 0.5) * jitterMs));
        setTimeout(run, at - now);
        return at;
    }
}
