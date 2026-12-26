/**
 * What one person alone meets (#101), over simulated worlds (see company.ts). Unset, a short smoke run
 * that checks the harness; the measurement is
 * `COMPANY_WORLDS=24 COMPANY_SECONDS=300 COMPANY_BOTS=16,22 npx vitest run test/company.test.ts`
 * (COMPANY_MODE=cruise for a person who flies; COMPANY_SEED sets the first world's seed;
 * COMPANY_TIME=1 times every tick, which wants a quiet machine), printing one JSON line per bot count.
 */
import { describe, expect, it } from 'vitest';
import { runCompany, summarize, type Company, type Mode } from './company';

const WORLDS = Number(process.env.COMPANY_WORLDS ?? 0);
const SECONDS = Number(process.env.COMPANY_SECONDS ?? 300);
const BOTS = (process.env.COMPANY_BOTS ?? '16,22').split(',').map(Number);
const MODE = (process.env.COMPANY_MODE ?? 'idle') as Mode;
const SEED = Number(process.env.COMPANY_SEED ?? 1000);
const TIME = process.env.COMPANY_TIME === '1';

describe('company', () => {
    it('smoke: a person alone meets bots, and the counts are counts', async () => {
        const r = await runCompany({ seed: 1, seconds: 20, bots: 16, timeTicks: true });
        expect(r.bots).toBe(16);
        expect(r.tickMs.length).toBe(20 * 30);
        expect(r.bytes).toBeGreaterThan(0);
        expect(r.onScreenMean).toBeGreaterThanOrEqual(0);
        expect(r.inViewMean).toBeGreaterThanOrEqual(r.onScreenMean);
        expect(r.noneShare).toBeLessThanOrEqual(1);
    }, 60_000);

    it.runIf(WORLDS > 0)('report', async () => {
        // Bot counts take turns inside each seed, so a slow minute on the machine lands on all of them.
        const by = new Map<number, Company[]>(BOTS.map((b) => [b, []]));
        for (let i = 0; i < WORLDS; i++) {
            for (const bots of BOTS) by.get(bots)!.push(await runCompany({ seed: SEED + i, seconds: SECONDS, bots, mode: MODE, timeTicks: TIME }));
        }
        for (const [bots, rs] of by) console.log('COMPANY ' + JSON.stringify({ mode: MODE, seed: SEED, askedBots: bots, ...summarize(rs) }));
    }, 3_600_000);
});
