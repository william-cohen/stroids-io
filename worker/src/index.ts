import type { Env } from './World';

export { World } from './World';

/**
 * Where the one World is created: eastern North America, near the middle of the player base.
 * A Durable Object never moves, and Cloudflare honours the hint only on the first get() for
 * its id (best effort), so this decides where the game lives. Change it before the first deploy.
 * (Not exported: a Worker module may export only handlers and Durable Object classes.)
 * https://developers.cloudflare.com/durable-objects/reference/data-location/
 */
const WORLD_LOCATION_HINT: DurableObjectLocationHint = 'enam';

/**
 * The Worker in front of the game. GET /ws (a WebSocket upgrade) goes to the one World
 * Durable Object; wrangler's static assets serve the client build for everything else.
 */
export default {
    async fetch(request, env): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname !== '/ws') return new Response('Not found', { status: 404 });
        if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response('Expected a WebSocket upgrade', { status: 426 });
        }
        return env.WORLD.get(env.WORLD.idFromName('world'), { locationHint: WORLD_LOCATION_HINT }).fetch(request);
    },
} satisfies ExportedHandler<Env>;
