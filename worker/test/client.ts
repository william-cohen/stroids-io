import {
    MsgType, decodeSnapshot, decodeWelcome, encodeHello, encodeInput,
    type Snapshot, type Welcome,
} from '@stroids/shared';

/** A bare test client for the binary protocol, on Node's built-in WebSocket. */
export class TestClient {
    readonly snapshots: Snapshot[] = [];
    welcome: Welcome | undefined;
    closed: { code: number; reason: string } | undefined;
    private waiters: Array<() => void> = [];
    private seq = 0;

    private constructor(readonly ws: WebSocket) {
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('message', (e) => {
            const data = e.data as ArrayBuffer;
            const type = new Uint8Array(data)[0];
            if (type === MsgType.Welcome) this.welcome = decodeWelcome(data) ?? undefined;
            if (type === MsgType.Snapshot) this.snapshots.push(decodeSnapshot(data)!);
            this.wake();
        });
        ws.addEventListener('close', (e) => {
            this.closed = { code: e.code, reason: e.reason };
            this.wake();
        });
    }

    static async connect(base: URL): Promise<TestClient> {
        const ws = new WebSocket(new URL('/ws', base.href.replace(/^http/, 'ws')).href);
        await new Promise<void>((resolve, reject) => {
            ws.addEventListener('open', () => resolve(), { once: true });
            ws.addEventListener('error', () => reject(new Error('ws failed')), { once: true });
        });
        return new TestClient(ws);
    }

    static async join(base: URL, name = 'Test'): Promise<TestClient> {
        const c = await TestClient.connect(base);
        c.ws.send(encodeHello(name));
        await c.until(() => c.welcome);
        return c;
    }

    send(data: ArrayBuffer | Uint8Array | string): void {
        this.ws.send(data);
    }

    /** Send the next input, stamped for `tick`. */
    input(tick: number, bits: number): number {
        this.ws.send(encodeInput(++this.seq, tick, bits));
        return this.seq;
    }

    /** Resolve once `check` returns something truthy; reject after `ms`. */
    async until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
        const deadline = Date.now() + ms;
        for (;;) {
            const v = check();
            if (v) return v;
            const left = deadline - Date.now();
            if (left <= 0) throw new Error('timed out waiting');
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, left);
                this.waiters.push(() => { clearTimeout(t); resolve(); });
            });
        }
    }

    /** The first snapshot after this call with tick >= `tick`. */
    snapshotAt(tick: number): Promise<Snapshot> {
        return this.until(() => this.snapshots.find((s) => s.tick >= tick));
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.ws.close(1000);
        await this.until(() => this.closed);
    }

    private wake(): void {
        const w = this.waiters;
        this.waiters = [];
        for (const f of w) f();
    }
}
