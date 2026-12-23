import { describe, expect, it } from 'vitest';
import { estimateHoldMinutes, reconstructTrades } from '../src/scoring/trades';
import type { Fill } from '../src/types';

const MIN = 60_000;
function fill(p: Partial<Fill> & Pick<Fill, 'side' | 'sz' | 'startPosition' | 'time'>): Fill {
  return { coin: 'BTC', px: 100, dir: '', closedPnl: 0, fee: 0, feeToken: 'USDC', liquidatedUser: null, ...p };
}

// Un trade = un ordre qui allège ou ferme une position.
describe('reconstructTrades', () => {
  it('un long simple, frais de clôture déduits', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0, px: 100, fee: 0.1, oid: 1 }),
      fill({ side: 'A', sz: 1, startPosition: 1, time: 60 * MIN, px: 110, closedPnl: 10, fee: 0.1, oid: 2 }),
    ]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ coin: 'BTC', side: 'LONG', openTime: 0, closeTime: 60 * MIN, peakNotional: 110 });
    expect(t[0]!.pnl).toBeCloseTo(9.9);
  });

  it('chaque ordre qui allège compte comme un trade, sans revenir à zéro', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 2, startPosition: 0, time: 0, oid: 1 }),
      fill({ side: 'A', sz: 1, startPosition: 2, time: 10 * MIN, closedPnl: 5, oid: 2 }),
      fill({ side: 'B', sz: 1, startPosition: 1, time: 20 * MIN, oid: 3 }),
      fill({ side: 'A', sz: 1, startPosition: 2, time: 30 * MIN, closedPnl: -3, oid: 4 }),
    ]);
    expect(t.map((x) => x.pnl)).toEqual([5, -3]);
  });

  it('les fills d’un même ordre forment un seul trade', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 3, startPosition: 0, time: 0, oid: 1 }),
      fill({ side: 'A', sz: 1, startPosition: 3, time: 5 * MIN, closedPnl: 2, oid: 9 }),
      fill({ side: 'A', sz: 2, startPosition: 2, time: 5 * MIN + 1, closedPnl: 4, oid: 9 }),
    ]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ pnl: 6, peakNotional: 300, closeTime: 5 * MIN + 1 });
  });

  it('durée de détention : premier entré, premier sorti, pondérée par la taille', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0, oid: 1 }),
      fill({ side: 'B', sz: 1, startPosition: 1, time: 20 * MIN, oid: 2 }),
      fill({ side: 'A', sz: 2, startPosition: 2, time: 30 * MIN, closedPnl: 1, oid: 3 }),
    ]);
    // lots de 30 min et 10 min → ouverture moyenne à 10 min
    expect(t[0]!.openTime).toBe(10 * MIN);
  });

  it('une position antérieure à l’historique compte, mais sans durée connue', () => {
    const t = reconstructTrades([
      fill({ side: 'A', sz: 2, startPosition: 5, time: 3, closedPnl: 50, oid: 1 }),
    ]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ side: 'LONG', pnl: 50, openTime: null });
  });

  it('un FLIP clôt la position et la part ouverte repart de l’heure du flip', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0, oid: 1 }),
      fill({ side: 'A', sz: 3, startPosition: 1, time: 10 * MIN, px: 90, closedPnl: -10, fee: 3, oid: 2 }),
      fill({ side: 'B', sz: 2, startPosition: -2, time: 40 * MIN, px: 80, closedPnl: 20, oid: 3 }),
    ]);
    expect(t.map((x) => [x.side, x.openTime, x.peakNotional])).toEqual([
      ['LONG', 0, 90],
      ['SHORT', 10 * MIN, 160],
    ]);
    expect(t[0]!.pnl).toBeCloseTo(-11); // un tiers des frais revient à la clôture
  });

  it('ignore le spot et les ordres qui n’allègent rien, trie par date', () => {
    const t = reconstructTrades([
      fill({ side: 'A', sz: 1, startPosition: 1, time: 2, closedPnl: 1, oid: 2 }),
      fill({ side: 'B', sz: 1, startPosition: 0, time: 1, oid: 1 }),
      fill({ coin: '@107', side: 'A', sz: 1, startPosition: 1, time: 3, closedPnl: 1, oid: 3 }),
      fill({ coin: 'ETH', side: 'B', sz: 1, startPosition: 0, time: 4, oid: 4 }),
    ]);
    expect(t.map((x) => [x.coin, x.openTime])).toEqual([['BTC', 1]]);
  });

  it('se recale si un fill manque (position incohérente)', () => {
    const t = reconstructTrades([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0, oid: 1 }),
      // fill manquant : la position est passée de 1 à 4
      fill({ side: 'A', sz: 2, startPosition: 4, time: 10 * MIN, closedPnl: 3, oid: 2 }),
    ]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ pnl: 3, openTime: null });
  });
});

describe('estimateHoldMinutes', () => {
  it('un aller-retour d’une heure donne 60 min', () => {
    expect(estimateHoldMinutes([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0 }),
      fill({ side: 'A', sz: 1, startPosition: 1, time: 60 * MIN }),
    ])).toBeCloseTo(60);
  });

  it('compte une position antérieure à l’historique (loi de Little)', () => {
    // 10 détenus en permanence, 1 vendu puis racheté chaque heure : rotation de 10 h
    const fills = [];
    for (let h = 0; h < 10; h++) {
      fills.push(fill({ side: 'A', sz: 1, startPosition: 10, time: h * 60 * MIN }));
      fills.push(fill({ side: 'B', sz: 1, startPosition: 9, time: h * 60 * MIN + 1 }));
    }
    fills.push(fill({ side: 'A', sz: 0.000001, startPosition: 10, time: 10 * 60 * MIN }));
    expect(estimateHoldMinutes(fills)).toBeCloseTo(600, -1);
  });

  it('pondère les cryptos par leur notionnel et vaut 0 sans clôture', () => {
    expect(estimateHoldMinutes([fill({ side: 'B', sz: 1, startPosition: 0, time: 0 })])).toBe(0);
    expect(estimateHoldMinutes([
      fill({ side: 'B', sz: 1, startPosition: 0, time: 0, px: 100 }),
      fill({ side: 'A', sz: 1, startPosition: 1, time: 10 * MIN, px: 100 }),
      fill({ coin: 'ETH', side: 'B', sz: 1, startPosition: 0, time: 0, px: 300 }),
      fill({ coin: 'ETH', side: 'A', sz: 1, startPosition: 1, time: 50 * MIN, px: 300 }),
    ])).toBeCloseTo(40); // (100×10 + 300×50) / (100 + 300)
  });
});
