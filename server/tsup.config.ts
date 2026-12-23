import { defineConfig } from 'tsup';

export default defineConfig({
    entry: ['src/index.ts'],
    format: ['esm'],
    target: 'node22',
    platform: 'node',
    sourcemap: true,
    clean: true,
    // @stroids/shared is TypeScript source with no build step, so inline it.
    noExternal: ['@stroids/shared'],
});
