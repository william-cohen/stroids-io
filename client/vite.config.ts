import { defineConfig } from 'vite';

export default defineConfig({
    // PixiJS 4 (and its polyfills) reference the Node/webpack `global`.
    define: { global: 'globalThis' },
    // ...and Node's `url` (webpack 4 polyfilled it automatically; Vite externalizes it).
    // The trailing slash makes the specifier resolve to the npm `url` package, not the builtin.
    resolve: { alias: { url: 'url/' } },
    // The game socket is same-origin /ws; in development `wrangler dev` serves it
    // (on WORKER_PORT when scripts/dev.mjs runs both).
    server: {
        proxy: { '/ws': { target: `http://localhost:${process.env.WORKER_PORT ?? 8787}`, ws: true } },
    },
});
