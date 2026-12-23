import { describe, expect, it } from 'vitest';
import { accountValueAt, computeMaxDrawdown, computeMetrics } from '../src/scoring/metrics';
import type { LeaderboardEntry, PerpHistory, Trade } from '../src/types';

const MIN = 60_000;
const entry: LeaderboardEntry = { address: '0xa', accountValue: 500, pnl30d: 1, roi30d: 0.2, vlm30d: 1, roiAllTime: 0.9 };
const trade = (pnl: number, holdMin: number, open = 1000): Trade =>
  ({ coin: 'BTC', side: 'LONG', openTime: open, closeTime: open + holdMin * MIN, pnl, peakNotional: 1000 });
const flatHistory: PerpHistory = { accountValue: [{ time: 0, value: 100 }], pnl: [{ time: 0, value: 0 }] };

describe('computeMetrics', () => {
  it('calcule réussite, profit factor, durée, levier, et lit la valeur du compte perps', () => {
    const m = computeMetrics({
      trades: [trade(10, 60), trade(-5, 30), trade(20, 90), trade(-5, 60)],
      entry,
      history: flatHistory,
    });
    expect(m).toEqual({
      winRate: 0.5, profitFactor: 3, roi30d: 0.2, roiAllTime: 0.9, maxDrawdown: 0,
      tradeCount: 4, avgHoldMinutes: 60, accountValue: 100, avgLeverage: 10,
    });
  });

  it("prend la valeur du compte perps (dernier point de l'historique), pas celle du classement qui inclut le spot", () => {
    const h: PerpHistory = { accountValue: [{ time: 0, value: 1000 }, { time: 10, value: 39 }], pnl: [{ time: 0, value: 0 }] };
    expect(computeMetrics({ trades: [], entry: { ...entry, accountValue: 18_000_000 }, history: h }).accountValue).toBe(39);
  });

  it('garde 0 si le compte perps est vide, et le classement si aucun historique', () => {
    const empty: PerpHistory = { accountValue: [{ time: 0, value: 500 }, { time: 10, value: 0 }], pnl: [{ time: 0, value: 0 }] };
    expect(computeMetrics({ trades: [], entry, history: empty }).accountValue).toBe(0);
    expect(computeMetrics({ trades: [], entry, history: { accountValue: [], pnl: [] } }).accountValue).toBe(500);
  });

  it('plafonne le profit factor sans perte, et renvoie des zéros sans trade', () => {
    expect(computeMetrics({ trades: [trade(5, 10)], entry, history: flatHistory }).profitFactor).toBe(10);
    const empty = computeMetrics({ trades: [], entry, history: flatHistory });
    expect([empty.winRate, empty.profitFactor, empty.avgHoldMinutes, empty.avgLeverage, empty.tradeCount])
      .toEqual([0, 0, 0, 0, 0]);
  });
});

describe('computeMaxDrawdown', () => {
  it('mesure la pire baisse de PnL rapportée au compte au pic', () => {
    const t = [0, 1, 2, 3, 4];
    const h: PerpHistory = {
      pnl: [0, 100, 50, 150, 30].map((value, i) => ({ time: t[i]!, value })),
      accountValue: [1000, 1100, 1050, 1150, 1030].map((value, i) => ({ time: t[i]!, value })),
    };
    expect(computeMaxDrawdown(h)).toBeCloseTo(120 / 1150);
  });
});

describe('computeMaxDrawdown (séries désalignées)', () => {
  it("rapporte la baisse à la valeur du compte à l'instant du pic, pas au même index", () => {
    const h: PerpHistory = {
      pnl: [{ time: 0, value: 0 }, { time: 10, value: 100 }, { time: 20, value: 40 }],
      accountValue: [{ time: 0, value: 1000 }, { time: 25, value: 2000 }],
    };
    expect(computeMaxDrawdown(h)).toBeCloseTo(60 / 1000);
  });
});

describe('computeMaxDrawdown (compte absent au pic)', () => {
  it("ignore une baisse dont le pic n'a aucune valeur de compte antérieure", () => {
    const h: PerpHistory = {
      pnl: [{ time: 0, value: 0 }, { time: 10, value: 100 }, { time: 20, value: 40 }],
      accountValue: [{ time: 15, value: 1000 }],
    };
    expect(computeMaxDrawdown(h)).toBe(0);
  });
});

describe('accountValueAt', () => {
  it('prend le dernier point antérieur, sinon la valeur de repli', () => {
    const pts = [{ time: 10, value: 5 }, { time: 20, value: 7 }];
    expect(accountValueAt(pts, 15, 99)).toBe(5);
    expect(accountValueAt(pts, 25, 99)).toBe(7);
    expect(accountValueAt(pts, 5, 99)).toBe(99);
  });
});
