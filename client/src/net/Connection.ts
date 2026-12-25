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
    /** Messages sent: what Cloudflare bills (each incoming one is 1/20 of a request). */
    messagesOut = 0;
    onOpen: () => void = () => {};
    onMessage: (data: ArrayBuffer) => void = () => {};
    onClose: () => void = () => {};

    private readonly ws: WebSocket;
    private readonly inbound = new DelayLine();
    private readonly outbound = new DelayLine();

    constructor(url: string, private readonly lag: LagOptions) {
        this.ws = new WebSocket(url);
        this.ws.binaryType = 'arraybuffer';
        this.ws.onopen = () => this.onOpen();
        this.ws.onclose = () => this.onClose();
        this.ws.onmessage = (e) => {
            const data = e.data;
            if (!(data instanceof ArrayBuffer)) return;
            this.bytesIn += data.byteLength;
            this.inbound.push(this.delayMs(), () => this.onMessage(data));
        };
    }

    /**
     * `spawn` ("x,y") and `loadout` ("lasers:3,bubble:1") are passed on to the server, which honours
     * them only under `npm run dev`.
     */
    static sameOrigin(lag: LagOptions, spawn?: string | null, loadout?: string | null): Connection {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const q = new URLSearchParams();
        if (spawn) q.set('spawn', spawn);
        if (loadout) q.set('loadout', loadout);
        const query = q.size ? `?${q}` : '';
        return new Connection(`${proto}//${location.host}/ws${query}`, lag);
    }

    send(data: ArrayBuffer): void {
        this.bytesOut += data.byteLength;
        this.messagesOut++;
        this.outbound.push(this.delayMs(), () => {
            if (this.ws.readyState === WebSocket.OPEN) this.ws.send(data);
        });
    }

    close(): void {
        this.onClose = () => {};
        this.ws.close();
    }

    private delayMs(): number {
        const { lagMs, jitterMs } = this.lag;
        return Math.max(0, lagMs / 2 + (Math.random() - 0.5) * jitterMs);
    }
}

/**
 * Delivers callbacks after a delay, strictly in the order they were pushed (like TCP):
 * one queue and one timer, so two near-equal deadlines can never swap.
 */
class DelayLine {
    private readonly queue: Array<{ at: number; run: () => void }> = [];
    private timer: ReturnType<typeof setTimeout> | undefined;

    push(delayMs: number, run: () => void): void {
        if (delayMs === 0 && this.queue.length === 0) return run();
        const last = this.queue.length ? this.queue[this.queue.length - 1].at : 0;
        this.queue.push({ at: Math.max(last, performance.now() + delayMs), run });
        if (this.timer === undefined) this.arm();
    }

    private arm(): void {
        this.timer = setTimeout(this.drain, Math.max(0, this.queue[0].at - performance.now()));
    }

    private readonly drain = (): void => {
        this.timer = undefined;
        const now = performance.now();
        while (this.queue.length && this.queue[0].at <= now + 1) this.queue.shift()!.run();
        if (this.queue.length) this.arm();
    };
}
