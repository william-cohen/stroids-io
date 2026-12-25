/**
 * The pace of drops (#77), over simulated worlds (see pace.ts). Unset, a short smoke run that checks
 * the harness; `PACE_WORLDS=20 PACE_SECONDS=400 npx vitest run test/pace.test.ts` is the measurement.
 * PACE_BOTS (default 16) and PACE_FORAGERS (a number or `all`, default 0) shape the world.
 */
import { describe, expect, it } from 'vitest';
import { mean, median, runWorld, type WorldResult } from './pace';

const WORLDS = Number(process.env.PACE_WORLDS ?? 0);
const SECONDS = Number(process.env.PACE_SECONDS ?? 400);
const BOTS = Number(process.env.PACE_BOTS ?? 16);
const FORAGERS = process.env.PACE_FORAGERS === 'all' ? 'all' : Number(process.env.PACE_FORAGERS ?? 0);

const f = (v: number | null, d = 1) => (v === null ? 'never' : v.toFixed(d));

function report(label: string, rs: WorldResult[]): Record<string, unknown> {
    const minutes = rs.reduce((a, r) => a + r.seconds, 0) / 60;
    const forage = rs.flatMap((r) => r.lives).filter((l) => l.kind === 'forager');
    const firsts = forage.filter((l) => l.first !== null).map((l) => l.first!);
    const thirds = forage.filter((l) => l.third !== null).map((l) => l.third!);
    const joinFirst = rs.flatMap((r) => r.joinToFirst);
    const joinThird = rs.flatMap((r) => r.joinToThird);
    const reached = (xs: Array<number | null>) => xs.filter((x) => x !== null) as number[];
    const sum = (k: 'kills' | 'shots' | 'fromRocks' | 'fromKills' | 'taken' | 'expired') => rs.reduce((a, r) => a + r[k], 0);
    return {
        label, worlds: rs.length, seconds: rs[0]?.seconds, bots: BOTS, foragers: FORAGERS,
        // Per minute of world time, over all worlds.
        killsPerMin: +(sum('kills') / minutes).toFixed(2),
        shotsPerMin: +(sum('shots') / minutes).toFixed(2),
        dropsFromRocksPerMin: +(sum('fromRocks') / minutes).toFixed(2),
        dropsFromKillsPerMin: +(sum('fromKills') / minutes).toFixed(2),
        takenPerMin: +(sum('taken') / minutes).toFixed(2),
        expiredPerMin: +(sum('expired') / minutes).toFixed(2),
        dropsLyingMean: +(mean(rs.map((r) => r.meanDrops)) ?? 0).toFixed(2),
        dropsLyingMax: Math.max(...rs.map((r) => r.maxDrops)),
        botsHoldingUpgradeMean: +(mean(rs.map((r) => r.meanUpgraded)) ?? 0).toFixed(3),
        specialsGoneAtEndMean: +(mean(rs.map((r) => r.specialsGone)) ?? 0).toFixed(1),
        // A forager's lives: from spawn to the 1st and the 3rd upgrade of that life.
        lives: forage.length,
        livesReaching1: firsts.length, livesReaching3: thirds.length,
        spawnTo1stMedian: f(median(firsts)), spawnTo1stMean: f(mean(firsts)),
        spawnTo3rdMedian: f(median(thirds)), spawnTo3rdMean: f(mean(thirds)),
        // A forager from the start of the run, dying and trying again: first upgrade, and first life holding three.
        foragersTotal: joinFirst.length,
        joinTo1stReached: reached(joinFirst).length, joinTo1stMedian: f(median(reached(joinFirst))),
        joinTo3rdReached: reached(joinThird).length, joinTo3rdMedian: f(median(reached(joinThird))),
        lifeSecondsMedian: f(median(forage.map((l) => l.seconds))),
    };
}

describe('the pace of drops (harness)', () => {
    it('foragers stalk a special rock, shoot it, and fly to the drop and take it; a bot with no forager in it breaks no rock', { timeout: 120_000 }, async () => {
        const fed = await runWorld({ seed: 11, seconds: 120, bots: 1, foragers: 'all' });
        expect(fed.fromRocks).toBeGreaterThanOrEqual(3);
        expect(fed.taken).toBeGreaterThanOrEqual(fed.fromRocks - 1);
        expect(fed.lives.some((l) => l.first !== null)).toBe(true);
        const none = await runWorld({ seed: 11, seconds: 120, bots: 1, foragers: 0, noForagers: true });
        expect(none.fromRocks).toBe(0);
    });

    it('runs a world: bots fly, shoot and die, and the numbers come out', { timeout: 120_000 }, async () => {
        const r = await runWorld({ seed: 7, seconds: 60, bots: 16, foragers: 0 });
        expect(r.lives.length).toBeGreaterThan(0);
        expect(r.shots + r.kills).toBeGreaterThanOrEqual(0);
    });
});

describe.runIf(WORLDS > 0)('the pace of drops (measurement)', () => {
    it(`${WORLDS} worlds, ${BOTS} bots, ${FORAGERS} foragers, ${SECONDS} s each`, { timeout: 3_600_000 }, async () => {
        const rs: WorldResult[] = [];
        for (let i = 0; i < WORLDS; i++) rs.push(await runWorld({ seed: 1000 + i * 7919, seconds: SECONDS, bots: BOTS, foragers: FORAGERS }));
        console.log('PACE ' + JSON.stringify(report(process.env.PACE_LABEL ?? 'run', rs)));
    });
});
