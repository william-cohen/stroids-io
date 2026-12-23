import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** wrangler.jsonc as data (it has comments, which TypeScript's config reader allows). */
const config = ts.parseConfigFileTextToJson(
    'wrangler.jsonc',
    readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), 'utf8'),
).config as Record<string, any>;

/**
 * What the first deploy fixes for good, or loses players on. A deploy runs what is in this file,
 * so these are checked here, not left to a read-through.
 */
describe('wrangler.jsonc, as deployed', () => {
    it('stores the World in SQLite: a class can never switch backend after its first deploy', () => {
        expect(config.migrations.length).toBeGreaterThan(0);
        for (const m of config.migrations) {
            expect(m.new_classes).toBeUndefined();
            expect(m.new_sqlite_classes ?? []).toEqual(expect.any(Array));
        }
        expect(config.migrations.flatMap((m: any) => m.new_sqlite_classes ?? [])).toContain('World');
    });

    it('waits for the world to empty before a deploy lands, for as long as allowed (24 h)', () => {
        expect(config.durable_objects.code_update_strategy).toEqual({ mode: 'deferred', max_delay: 86400 });
    });

    it('has the compatibility date from which a pending timer holds off eviction', () => {
        expect(config.compatibility_date >= '2026-10-01').toBe(true);
    });

    it('is production by default, with no dev switches', () => {
        expect(config.vars.ENV).toBe('production');
        expect(config.vars.MAX_CONNECTIONS_PER_IP).toBeGreaterThan(0);
        expect(Object.keys(config.vars).filter((k) => k.startsWith('DEV_'))).toEqual([]);
    });

    it('is on workers.dev, with Workers logs off (turning them on restarts the Durable Object)', () => {
        expect(config.workers_dev).toBe(true);
        expect(config.observability).toEqual({ enabled: false });
    });
});
