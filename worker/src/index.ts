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
        const world = () => env.WORLD.get(env.WORLD.idFromName(WORLD_NAME), { locationHint: WORLD_LOCATION_HINT });
        // Load test stats (worker/scripts/load.ts): the World's counters and tick timings, in development only.
        if (url.pathname === '/stats' && env.ENV !== 'production') {
            return world().fetch(new Request(new URL(`/__stats${url.search}`, url), { headers: { Accept: 'application/json' } }));
        }
        if (url.pathname !== '/ws') return new Response('Not found', { status: 404 });
        if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response('Expected a WebSocket upgrade', { status: 426 });
        }
        return world().fetch(request);
    },
} satisfies ExportedHandler<Env>;
