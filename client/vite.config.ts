import { defineConfig } from 'vite';

export default defineConfig({
    // The game socket is same-origin /ws; in development `wrangler dev` serves it
    // (on WORKER_PORT when scripts/dev.mjs runs both).
    server: {
        proxy: { '/ws': { target: `http://localhost:${process.env.WORKER_PORT ?? 8787}`, ws: true } },
    },
});
