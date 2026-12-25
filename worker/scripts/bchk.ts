import { encodeHello } from '@stroids/shared';
import { World } from '../src/World';
const ctx = { storage: { get: async () => undefined, put: async () => {} }, blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(), getWebSockets: () => [], acceptWebSocket: () => {} } as unknown as DurableObjectState;
const world = new World(ctx, {} as never, () => 1_766_448_000_000);
await new Promise((r) => setTimeout(r, 0));
const ws = { send: (d: Uint8Array) => console.log('sent', d.byteLength), close() {}, readyState: 1 } as unknown as WebSocket;
world.webSocketMessage(ws, encodeHello('x'));
console.log(world.getStats());
