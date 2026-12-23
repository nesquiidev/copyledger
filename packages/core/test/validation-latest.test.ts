import { describe, expect, it } from 'vitest';
import { insertCandidates, insertOutcome, listCandidates, listLatestCandidates, openDb, type CandidateRecord } from '../src/db';

const cand = (o: Partial<CandidateRecord> = {}): CandidateRecord => ({
  runTime: 1000, address: '0xa', rawRank: 1, status: 'retenu', reasons: [], score: 0.8, scoreRank: 1, tracked: true,
  base: { time: 1000, pnl: 100, value: 10_000 }, metricsJson: '{}', ...o,
});

describe('listLatestCandidates', () => {
  it('ne renvoie que la dernière découverte, avec le ROI mesuré à 7 et 14 jours', () => {
    const db = openDb(':memory:');
    expect(listLatestCandidates(db)).toEqual([]);
    insertCandidates(db, [
      cand(),
      cand({ runTime: 5000 }),
      cand({ runTime: 5000, address: '0xb', rawRank: 2, status: 'rejeté', reasons: ['minTradeCount'], score: null, scoreRank: null, tracked: false }),
    ]);
    const idA = listCandidates(db).find((c) => c.runTime === 5000 && c.address === '0xa')!.id;
    insertOutcome(db, { candidateId: idA, horizonDays: 7, measuredAt: 9000, roi: 0.05, pnl: 500, status: 'ok', note: null });
    insertOutcome(db, { candidateId: idA, horizonDays: 14, measuredAt: 9000, roi: null, pnl: null, status: 'non mesurable', note: 'trou' });
    const last = listLatestCandidates(db);
    expect(last.map((c) => c.address)).toEqual(['0xa', '0xb']);
    expect(last[0]).toMatchObject({ roi7: 0.05, roi14: null });
    expect(last[1]).toMatchObject({ roi7: null, roi14: null, reasons: ['minTradeCount'], status: 'rejeté' });
  });
});
