import { describe, expect, it } from 'vitest';
import {
  getCopyEquity, getCopyOverview, insertCopyEquity, insertCopyFunding, insertCopyJournal, insertCopyOrder,
  listCopyOrdersSince, loadCopyState, openDb, saveCopyLive, saveCopyState, sumCopyFundingBetween,
} from '../src/db';
import type { CopyOrder, LiveSnapshot } from '../src/copy/types';

const order = (time: number, over: Partial<CopyOrder> = {}): CopyOrder => ({
  time, coin: 'BTC', sz: 0.1, avgPx: 50_010, midPx: 50_000, slippage: 1, fee: 2.25, realizedPnl: 0,
  reason: 'rééquilibrage', contributors: [{ address: '0xa', rank: 1, share: 1 }], lagMs: 1500, ...over,
});

describe('copy db', () => {
  it('enregistre et relit l’état du compte dans l’ordre', () => {
    const db = openDb(':memory:');
    expect(loadCopyState(db)).toBeNull();
    const state = {
      balance: 9_990,
      positions: [
        { coin: 'ETH', szi: -1, entryPx: 2_000, openedAt: 2, funding: 0.5 },
        { coin: 'BTC', szi: 0.1, entryPx: 50_000, openedAt: 1, funding: -0.2 },
      ],
      today: { day: '2026-12-14', startEquity: 10_000 },
      previousDay: null,
    };
    saveCopyState(db, state);
    expect(loadCopyState(db)).toEqual(state);
    saveCopyState(db, { ...state, positions: [] });
    expect(loadCopyState(db)!.positions).toEqual([]);
  });

  it('ordres, funding, journal et coûts dans la vue d’ensemble', () => {
    const db = openDb(':memory:');
    const now = 10 * 86_400_000;
    insertCopyOrder(db, order(now - 1000));
    insertCopyOrder(db, order(now - 500, { coin: 'ETH', lagMs: null, slippage: 0.5, fee: 1 }));
    insertCopyFunding(db, [
      { time: now - 2 * 86_400_000, coin: 'BTC', rate: 0.00001, amount: -1 },
      { time: now - 3_600_000, coin: 'BTC', rate: 0.00001, amount: -0.5 },
    ]);
    insertCopyJournal(db, { time: now - 100, kind: 'top10', message: 'entrée de #3' });
    const live = { time: now, equity: 10_000 } as LiveSnapshot;
    saveCopyLive(db, live);
    const o = getCopyOverview(db, { orderLimit: 10, journalLimit: 10, now });
    expect(o.live).toEqual(live);
    expect(o.orders.map((x) => x.coin)).toEqual(['ETH', 'BTC']);
    expect(o.orders[1]!.contributors).toEqual([{ address: '0xa', rank: 1, share: 1 }]);
    expect(o.journal).toEqual([{ time: now - 100, kind: 'top10', message: 'entrée de #3' }]);
    expect(o.costs).toEqual({ fees: 3.25, slippage: 1.5, funding: -1.5, funding24h: -0.5, avgLagMs: 1500 });
    expect(listCopyOrdersSince(db, now - 600).map((x) => x.coin)).toEqual(['ETH']);
  });

  it('somme du funding sur un intervalle [début, fin)', () => {
    const db = openDb(':memory:');
    insertCopyFunding(db, [
      { time: 100, coin: 'BTC', rate: 0, amount: -1 },
      { time: 200, coin: 'BTC', rate: 0, amount: -2 },
      { time: 300, coin: 'BTC', rate: 0, amount: -4 },
    ]);
    expect(sumCopyFundingBetween(db, 100, 300)).toBe(-3);
  });

  it('courbe d’équité échantillonnée à maxPoints, dernier point conservé', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 100; i++) insertCopyEquity(db, { time: i, equity: 10_000 + i, balance: 10_000, margin: 0, exposure: 0 });
    const pts = getCopyEquity(db, 50, 10);
    expect(pts.length).toBeLessThanOrEqual(11);
    expect(pts[0]).toEqual({ time: 50, value: 10_050 });
    expect(pts.at(-1)).toEqual({ time: 99, value: 10_099 });
  });
});
