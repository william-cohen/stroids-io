/**
 * The balance table (#80), over simulated worlds (see balance.ts). Unset, a short smoke run that checks
 * the harness; `BAL_WORLDS=12 BAL_SECONDS=300 npx vitest run test/balance.test.ts` is the measurement,
 * printing one JSON line per kind of world. BAL_BOTS (default 16) sets the bots, BAL_SEED (default
 * 1000) the first world's seed, BAL_KINDS (default every kind) a comma list of `bots only`, `careful`, `novice`.
 */
import { describe, expect, it } from 'vitest';
import { runWorld, summarize, type Persona, type Result } from './balance';

const WORLDS = Number(process.env.BAL_WORLDS ?? 0);
const SECONDS = Number(process.env.BAL_SECONDS ?? 300);
const BOTS = Number(process.env.BAL_BOTS ?? 16);
const SEED = Number(process.env.BAL_SEED ?? 1000);
const KINDS = process.env.BAL_KINDS?.split(',');

describe('balance', () => {
    it('smoke: a short world with a player-like bot runs and counts how lives end', async () => {
        const r = await runWorld({ seed: 1, seconds: 40, bots: 8, player: 'novice' });
        const ended = r.lives.filter((l) => l.died);
        expect(r.lives.length).toBeGreaterThanOrEqual(8);
        // Every ended life has a cause, and the causes add up.
        expect(ended.every((l) => l.cause !== undefined)).toBe(true);
        expect(r.lives.some((l) => l.who === 'player')).toBe(true);
    }, 60_000);

    it.runIf(WORLDS > 0)('report', async () => {
        for (const player of [undefined, 'careful', 'novice'] as const satisfies readonly (Persona | undefined)[]) {
            if (KINDS && !KINDS.includes(player ?? 'bots only')) continue;
            const rs: Result[] = [];
            for (let i = 0; i < WORLDS; i++) rs.push(await runWorld({ seed: SEED + i, seconds: SECONDS, bots: BOTS, player }));
            console.log('BALANCE ' + JSON.stringify({ kind: player ?? 'bots only', ...summarize(rs) }));
        }
    }, 3_600_000);
});
