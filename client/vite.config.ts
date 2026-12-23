import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    // React 16.8 has no automatic JSX runtime (react/jsx-runtime), so use classic.
    // The plugin still asks Vite to pre-bundle react/jsx-runtime, which React 16.8 lacks
    // ("Failed to resolve dependency"), so take those back out.
    plugins: [
        react({ jsxRuntime: 'classic' }),
        {
            name: 'no-jsx-runtime-prebundle',
            configResolved(config) {
                const include = config.optimizeDeps.include;
                if (include) config.optimizeDeps.include = include.filter((d) => !d.startsWith('react/jsx'));
            },
        },
    ],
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
