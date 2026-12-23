import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@stroids/shared';

class Latency {
    private static INTERVAL = 2000;

    private socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    private currentLatency: number;

    constructor(socket: Socket<ServerToClientEvents, ClientToServerEvents>) {
        this.socket = socket;
        this.currentLatency = 0;
    }

    static init(socket: Socket<ServerToClientEvents, ClientToServerEvents>) {
        return new Latency(socket);
    }

    /** Measure the round trip (ms) every INTERVAL, via the server's `latency` ack. */
    start(onMeasure: (ms: number) => void) {
        setInterval(() => {
            if (!this.socket.connected) return;
            const sent = performance.now();
            this.socket.emit('latency', () => {
                const ms = Math.round(performance.now() - sent);
                this.calc(ms);
                onMeasure(ms);
            });
        }, Latency.INTERVAL);
    }

    calc(ms: number) {
        this.currentLatency = ms;
    }

}

export default Latency;
