import { describe, expect, it } from 'vitest';
import { changes, correlation, curveStats, fillPrices, positionsByStep, replayCaps, type ReplayInput } from '../src/copy';

const STEP = 900_000;
const grid = [0, 1, 2, 3].map((k) => k * STEP);

// un short de 1 unité ouvert au pas 0 sur un coin qui monte de 100 à 110 en deux pas
const input = (o: Partial<ReplayInput> = {}): ReplayInput => ({
  grid, orders: [{ time: 0, coin: 'X', sz: -1 }], prices: { X: [100, 100, 105, 110] },
  startEquity: 1000, feeRate: 0, maxLeverage: 5, ...o,
});

describe('rejeu : positions et prix', () => {
  it('cumule les ordres jusqu\'à l\'instant du pas, inclus', () => {
    const p = positionsByStep(grid, [{ time: 0, coin: 'X', sz: -1 }, { time: STEP, coin: 'X', sz: 0.4 }, { time: 3 * STEP, coin: 'Y', sz: 2 }], ['X', 'Y']);
    expect(p.X).toEqual([-1, -0.6, -0.6, -0.6]);
    expect(p.Y).toEqual([0, 0, 0, 2]);
  });

  it('complète les cotes manquantes par la dernière connue, puis la première', () => {
    expect(fillPrices([null, 10, null, 12, null])).toEqual([10, 10, 10, 12, 12]);
    expect(fillPrices([null, null])).toEqual([0, 0]);
  });
});

describe('rejeu : replayCaps', () => {
  it('valorise les positions du pas précédent sur la variation de prix', () => {
    const r = replayCaps(input());
    // short de 1 : −0 au pas 1 (100→100), −5 au pas 2, −5 au pas 3
    expect(r.curve).toEqual([1000, 1000, 995, 990]);
  });

  it('retire les frais sur le volume échangé', () => {
    const r = replayCaps(input({ feeRate: 0.01 }));
    // ouverture au pas 1 (le pas 0 n'a pas de position précédente) : |−1| × 100 × 1 % = 1 $
    expect(r.fees).toBeCloseTo(1, 9);
    expect(r.curve[3]).toBeCloseTo(990 - 1, 9);
  });

  it('plafond net : réduit le côté dominant pour que |longs − shorts| ≤ plafond × équité', () => {
    // short de 1 à 100 = 100 $ d'exposition nette sur 1000 $ d'équité (0,1×) ; plafond 0,05× → on ne garde que 50 $ (0,5 unité)
    // prix à plat jusqu'au pas 2, puis +10 : la perte est de 0,5 × 10
    const r = replayCaps(input({ prices: { X: [100, 100, 100, 110] } }), { netCap: 0.05 });
    expect(r.curve[3]).toBeCloseTo(1000 - 0.5 * 10, 6);
  });

  it('plafond net : un compte net acheteur est plafonné du côté acheteur', () => {
    const r = replayCaps(input({ orders: [{ time: 0, coin: 'X', sz: 1 }], prices: { X: [100, 100, 100, 90] } }), { netCap: 0.05 });
    expect(r.curve[3]).toBeCloseTo(1000 - 0.5 * 10, 6);
  });

  it('plafond net : les positions de l\'autre côté sont conservées', () => {
    const r = replayCaps({
      ...input({ orders: [{ time: 0, coin: 'X', sz: -2 }, { time: 0, coin: 'Y', sz: 1 }] }),
      prices: { X: [100, 100, 100, 100], Y: [100, 100, 110, 110] },
    }, { netCap: 0.1 });
    // shorts 200, longs 100, net −100 sur 1000 d'équité = 0,1× : sous le plafond, rien n'est touché ; Y gagne 10
    expect(r.curve[3]).toBeCloseTo(1010, 6);
  });

  it('part max par crypto : borne la valeur de chaque position à part × levier × équité', () => {
    // 1 × 100 = 100 $ ; limite 0,05 × 5 × 1000 = 250 $ : rien ne change ; limite 0,01 × 5 × 1000 = 50 $ : on garde la moitié
    const flat = input({ prices: { X: [100, 100, 100, 110] } });
    expect(replayCaps(flat, { coinShare: 0.05 }).curve[3]).toBeCloseTo(1000 - 10, 6);
    expect(replayCaps(flat, { coinShare: 0.01 }).curve[3]).toBeCloseTo(1000 - 5, 6);
  });

  it('décrit l\'exposition nette demandée par les traders, avant plafond', () => {
    const r = replayCaps(input());
    expect(r.netShortSteps).toBe(3);
    expect(r.netRatioMax).toBeLessThan(0);
    expect(r.netRatioMean).toBeCloseTo(-0.1, 1);
  });
});

describe('rejeu : statistiques', () => {
  it('creux maximal et pire journée', () => {
    const day = 86_400_000;
    const g = [0, 1, 2, 3].map((k) => k * (day / 2)); // deux pas par jour
    const s = curveStats(g, [100, 120, 90, 99], 0);
    expect(s.maxDrawdown).toBeCloseTo(0.25, 9); // 120 → 90
    expect(s.dayReturns).toHaveLength(2);
    expect(s.worstDay).toBeCloseTo(99 / 90 - 1, 9); // jour 2 : 90 → 99 ; jour 1 : 100 → 120
  });

  it('corrélation de Pearson, null sans variance ni points', () => {
    expect(correlation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 9);
    expect(correlation([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1, 9);
    expect(correlation([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(correlation([1, 2], [1, 2])).toBeNull();
  });

  it('variations espacées de n pas', () => {
    expect(changes([10, 12, 15, 11, 20], 2)).toEqual([5, 5]);
  });
});
