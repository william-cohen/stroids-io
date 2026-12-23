import type { Env } from './World';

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
        return env.WORLD.get(env.WORLD.idFromName('world')).fetch(request);
    },
} satisfies ExportedHandler<Env>;
