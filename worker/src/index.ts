import type { Env } from './World';
import { WORLD_NAME, WORLD_LOCATION_HINT } from './placement';

export { World } from './World';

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
        return env.WORLD.get(env.WORLD.idFromName(WORLD_NAME), { locationHint: WORLD_LOCATION_HINT }).fetch(request);
    },
} satisfies ExportedHandler<Env>;
