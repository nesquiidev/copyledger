import { describe, expect, it } from 'vitest';
import { passesFilters, rejectReasons, percentileRanks, prefilter, scoreCandidates, selectTracked } from '../src/scoring/score';
import type { Weights, Filters } from '../src/config';
import type { LeaderboardEntry, Metrics, ScoredWallet } from '../src/types';

const m = (over: Partial<Metrics> = {}): Metrics => ({
  winRate: 0.5, profitFactor: 1.5, roi30d: 0.1, roiAllTime: 0.3, maxDrawdown: 0.2,
  tradeCount: 50, avgHoldMinutes: 60, accountValue: 2e5, avgLeverage: 5, ...over,
});
const zeroWeights: Weights = {
  winRate: 0, profitFactor: 0, roi30d: 0, roiAllTime: 0, maxDrawdown: 0,
  tradeCount: 0, avgHoldMinutes: 0, accountValue: 0, avgLeverage: 0,
};
const filters: Filters = { minAccountValue: 1e5, minTradeCount: 30, minAvgHoldMinutes: 15, maxDrawdownLimit: 0.5, maxAvgLeverage: 25, perfectWinRate: 0.98, maxDrawdownWhenPerfect: 0.25 };

describe('prefilter', () => {
  it('garde les comptes rentables et suffisants, triés par PnL 30 j', () => {
    const e = (address: string, over: Partial<LeaderboardEntry>): LeaderboardEntry =>
      ({ address, accountValue: 2e5, pnl30d: 10, roi30d: 0.1, vlm30d: 1, roiAllTime: 0.1, ...over });
    const out = prefilter([
      e('a', { pnl30d: 5 }), e('b', { pnl30d: 50 }), e('small', { accountValue: 10 }),
      e('loser', { roi30d: -0.1 }), e('idle', { vlm30d: 0 }), e('c', { pnl30d: 20 }),
    ], { minAccountValue: 1e5, candidatePoolSize: 2 });
    expect(out.map((x) => x.address)).toEqual(['b', 'c']);
  });
});

describe('rejectReasons', () => {
  it('liste chaque filtre non passé', () => {
    expect(rejectReasons(m(), filters)).toEqual([]);
    expect(rejectReasons(m({ tradeCount: 29, avgHoldMinutes: 10 }), filters)).toEqual(['minTradeCount', 'minAvgHoldMinutes']);
    expect(rejectReasons(m({ maxDrawdown: Number.NaN }), filters)).toEqual(['maxDrawdownLimit']);
  });

  it('écarte une réussite quasi parfaite avec un drawdown élevé (pertes gardées en portefeuille)', () => {
    expect(rejectReasons(m({ winRate: 1, maxDrawdown: 0.46 }), filters)).toEqual(['maxDrawdownWhenPerfect']);
    expect(rejectReasons(m({ winRate: 0.98, maxDrawdown: 0.3 }), filters)).toEqual(['maxDrawdownWhenPerfect']);
  });

  it('garde une réussite parfaite au drawdown faible, et un drawdown élevé sans réussite parfaite', () => {
    expect(rejectReasons(m({ winRate: 1, maxDrawdown: 0.1 }), filters)).toEqual([]);
    expect(rejectReasons(m({ winRate: 1, maxDrawdown: 0.25 }), filters)).toEqual([]);
    expect(rejectReasons(m({ winRate: 0.9, maxDrawdown: 0.4 }), filters)).toEqual([]);
  });

  it('cumule avec le plafond de drawdown général', () => {
    expect(rejectReasons(m({ winRate: 1, maxDrawdown: 0.6 }), filters)).toEqual(['maxDrawdownLimit', 'maxDrawdownWhenPerfect']);
  });

  it('écarte un drawdown illisible (NaN) sur une réussite parfaite', () => {
    expect(rejectReasons(m({ winRate: 1, maxDrawdown: Number.NaN }), filters)).toContain('maxDrawdownWhenPerfect');
  });
});

describe('passesFilters', () => {
  it('applique chaque seuil', () => {
    expect(passesFilters(m(), filters)).toBe(true);
    expect(passesFilters(m({ tradeCount: 29 }), filters)).toBe(false);
    expect(passesFilters(m({ avgHoldMinutes: 10 }), filters)).toBe(false);
    expect(passesFilters(m({ maxDrawdown: 0.6 }), filters)).toBe(false);
    expect(passesFilters(m({ avgLeverage: 30 }), filters)).toBe(false);
    expect(passesFilters(m({ accountValue: 5e4 }), filters)).toBe(false);
  });
});

describe('percentileRanks', () => {
  it('normalise entre 0 et 1, ex aequo moyennés', () => {
    expect(percentileRanks([10, 30, 20])).toEqual([0, 1, 0.5]);
    expect(percentileRanks([5, 5, 10])).toEqual([0.25, 0.25, 1]);
    expect(percentileRanks([7])).toEqual([1]);
  });
});

describe('scoreCandidates', () => {
  it('pondère les rangs et inverse drawdown/levier', () => {
    const out = scoreCandidates(
      [
        { address: 'b', metrics: m({ winRate: 0.5, maxDrawdown: 0.3 }) },
        { address: 'a', metrics: m({ winRate: 0.6, maxDrawdown: 0.1 }) },
      ],
      { ...zeroWeights, winRate: 1, maxDrawdown: 1 },
    );
    expect(out.map((s) => [s.address, s.rank, s.score])).toEqual([['a', 1, 1], ['b', 2, 0]]);
  });
  it('renvoie une liste vide sans candidat', () => {
    expect(scoreCandidates([], zeroWeights)).toEqual([]);
  });
});

describe('selectTracked', () => {
  it('top N en ws, épinglés puis suivants en polling, dans la limite totale', () => {
    const scored: ScoredWallet[] = ['a', 'b', 'c', 'd', 'e'].map((address, i) => ({
      address, metrics: m(), score: 1 - i / 10, rank: i + 1,
    }));
    const sel = selectTracked(scored, ['z', 'd'], { trackedCount: 4, websocketCount: 2 });
    expect(sel.map((s) => [s.address, s.mode, s.rank])).toEqual([
      ['a', 'ws', 1], ['b', 'ws', 2], ['z', 'poll', null], ['d', 'poll', 4],
    ]);
  });
  it('un épinglé du top reste en ws et complète avec les suivants', () => {
    const scored: ScoredWallet[] = ['a', 'b', 'c'].map((address, i) => ({ address, metrics: m(), score: 1, rank: i + 1 }));
    const sel = selectTracked(scored, ['a'], { trackedCount: 3, websocketCount: 1 });
    expect(sel.map((s) => [s.address, s.mode])).toEqual([['a', 'ws'], ['b', 'poll'], ['c', 'poll']]);
  });
});
