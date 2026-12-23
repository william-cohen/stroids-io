import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    // React 16.8 has no automatic JSX runtime (react/jsx-runtime), so use classic.
    plugins: [react({ jsxRuntime: 'classic' })],
    // PixiJS 4 (and its polyfills) reference the Node/webpack `global`.
    define: { global: 'globalThis' },
    // ...and Node's `url` (webpack 4 polyfilled it automatically; Vite externalizes it).
    // The trailing slash makes the specifier resolve to the npm `url` package, not the builtin.
    resolve: { alias: { url: 'url/' } },
    // The game socket is same-origin /ws; in development `wrangler dev` serves it.
    server: {
        proxy: { '/ws': { target: 'http://localhost:8787', ws: true } },
    },
});
