import { describe, expect, it } from 'vitest';
import { capExposure, computeTargets, planOrders } from '../src/copy/target';

const markets = { BTC: { szDecimals: 3, maxLeverage: 40 }, ETH: { szDecimals: 2, maxLeverage: 25 } };
const marks = { BTC: 50_000, ETH: 2_000 };
const trader = (address: string, rank: number, accountValue: number, positions: { coin: string; szi: number }[]) =>
  ({ address, rank, accountValue, positions });

describe('computeTargets (trader en sortie douce)', () => {
  const leaving = (positions: { coin: string; szi: number }[], exitCaps: Record<string, number>) =>
    ({ ...trader('0xs', 20, 100_000, positions), exitCaps });

  it('copie ce qu\u2019il détient déjà, mais pas ses augmentations ni ses nouvelles positions', () => {
    // part 1 000 $, ratio 1/100 : 2 BTC au départ ; le trader monte à 5 BTC et ouvre de l'ETH
    const t = computeTargets([leaving([{ coin: 'BTC', szi: 5 }, { coin: 'ETH', szi: -10 }], { BTC: 2 })], 10_000, 10);
    expect(t.get('BTC')!.szi).toBeCloseTo(0.02);
    expect(t.has('ETH')).toBe(false);
  });

  it('le rapport part ÷ valeur du compte est plafonné à sa valeur de sortie : son compte qui baisse ne grossit pas la copie', () => {
    // à la sortie : part 1 000 $ ÷ 100 000 $ = 1/100 ; son compte tombe à 50 000 $ (ratio brut 1/50)
    const t = computeTargets([{ ...leaving([{ coin: 'BTC', szi: 2 }], { BTC: 2 }), accountValue: 50_000, exitRatio: 1 / 100 }], 10_000, 10);
    expect(t.get('BTC')!.szi).toBeCloseTo(0.02); // et non 0,04
    // son compte monte : le ratio baisse, la copie suit à la baisse
    const up = computeTargets([{ ...leaving([{ coin: 'BTC', szi: 2 }], { BTC: 2 }), accountValue: 200_000, exitRatio: 1 / 100 }], 10_000, 10);
    expect(up.get('BTC')!.szi).toBeCloseTo(0.01);
  });

  it('suit ses réductions, et une position retournée n\u2019est plus copiée', () => {
    const t = computeTargets([leaving([{ coin: 'BTC', szi: 1 }, { coin: 'ETH', szi: 3 }], { BTC: 2, ETH: -3 })], 10_000, 10);
    expect(t.get('BTC')!.szi).toBeCloseTo(0.01);
    expect(t.has('ETH')).toBe(false);
  });

  it('un short en sortie douce reste un short', () => {
    const t = computeTargets([leaving([{ coin: 'ETH', szi: -8 }], { ETH: -5 })], 10_000, 10);
    expect(t.get('ETH')!.szi).toBeCloseTo(-0.05);
  });
});

describe('computeTargets', () => {
  it('additionne les traders au prorata de leur compte, avec les parts de chacun', () => {
    // équité 10 000 / 10 traders = 1 000 $ de part ; ratios 1/100 et 1/1000
    const t = computeTargets([
      trader('0xa', 1, 100_000, [{ coin: 'BTC', szi: 2 }]),
      trader('0xb', 2, 1_000_000, [{ coin: 'BTC', szi: 30 }, { coin: 'ETH', szi: -10 }]),
    ], 10_000, 10);
    expect(t.get('BTC')!.szi).toBeCloseTo(0.02 + 0.03);
    expect(t.get('ETH')!.szi).toBeCloseTo(-0.01);
    expect(t.get('BTC')!.contributors).toEqual([
      { address: '0xb', rank: 2, share: expect.closeTo(0.6) },
      { address: '0xa', rank: 1, share: expect.closeTo(0.4) },
    ]);
  });

  it('des sens opposés s’annulent ; un compte inconnu est ignoré', () => {
    const t = computeTargets([
      trader('0xa', 1, 100_000, [{ coin: 'BTC', szi: 1 }]),
      trader('0xb', 2, 100_000, [{ coin: 'BTC', szi: -1 }]),
      trader('0xc', 3, 0, [{ coin: 'ETH', szi: 5 }]),
    ], 10_000, 10);
    expect(t.get('BTC')!.szi).toBeCloseTo(0);
    expect(t.has('ETH')).toBe(false);
  });
});

describe('capExposure', () => {
  it('réduit toutes les cibles au-delà de 5 × l’équité', () => {
    const t = computeTargets([trader('0xa', 1, 1_000, [{ coin: 'BTC', szi: 1 }])], 10_000, 10);
    // cible 1 BTC = 50 000 $ ; plafond 5 × 1 000 $ d'équité = 5 000 $
    expect(capExposure(t, marks, 1_000, 5)).toBeCloseTo(0.1);
    expect(t.get('BTC')!.szi).toBeCloseTo(0.1);
    expect(capExposure(t, marks, 1_000, 5)).toBe(1);
  });
});

describe('planOrders', () => {
  const base = { marks, markets, minOrderUsd: 10, rebalanceBand: 0.05, stopped: false };
  const tg = (coin: string, szi: number) => new Map([[coin, { coin, szi, contributors: [] }]]);

  it('ouvre la cible arrondie aux décimales de la crypto', () => {
    expect(planOrders({ ...base, targets: tg('BTC', 0.12345), positions: [] }))
      .toEqual([{ coin: 'BTC', sz: 0.123, reason: 'rééquilibrage', contributors: [] }]);
  });

  it('ignore un écart sous 10 $ ou sous 5 % de la cible', () => {
    const pos = [{ coin: 'BTC', szi: 0.1, entryPx: 50_000, openedAt: 0, funding: 0 }];
    expect(planOrders({ ...base, targets: tg('BTC', 0.104), positions: pos })).toEqual([]); // 200 $ < 5 % de 5 200 $
    expect(planOrders({ ...base, targets: tg('ETH', 0.004), positions: [] })).toEqual([]); // arrondi à 0,00 ETH
  });

  it('un écart sous 10 $ est ignoré dans les deux sens, comme sur un vrai compte (seule la fermeture exacte passe)', () => {
    const cheap = { marks: { SOL: 1 }, markets: { SOL: { szDecimals: 0, maxLeverage: 20 } } };
    const pos = [{ coin: 'SOL', szi: 40, entryPx: 1, openedAt: 0, funding: 0 }]; // 40 $
    expect(planOrders({ ...base, ...cheap, targets: tg('SOL', 33), positions: pos })).toEqual([]); // -7 $
    expect(planOrders({ ...base, ...cheap, targets: tg('SOL', 47), positions: pos })).toEqual([]); // +7 $
    expect(planOrders({ ...base, ...cheap, targets: tg('SOL', 29), positions: pos })) // -11 $ : passe
      .toEqual([{ coin: 'SOL', sz: -11, reason: 'rééquilibrage', contributors: [] }]);
  });

  it('réduction sous la bande de 5 % de la cible : toujours ignorée', () => {
    const cheap = { marks: { SOL: 1 }, markets: { SOL: { szDecimals: 0, maxLeverage: 20 } } };
    const pos = [{ coin: 'SOL', szi: 100, entryPx: 1, openedAt: 0, funding: 0 }];
    expect(planOrders({ ...base, ...cheap, targets: tg('SOL', 97), positions: pos })).toEqual([]); // 3 $ < 5 % de 97 $
  });

  it('solde une position dont la cible est nulle, même petite', () => {
    const pos = [{ coin: 'ETH', szi: 0.002, entryPx: 2_000, openedAt: 0, funding: 0 }];
    expect(planOrders({ ...base, targets: new Map(), positions: pos }))
      .toEqual([{ coin: 'ETH', sz: -0.002, reason: 'solde', contributors: [] }]);
  });

  it('stop journalier : n’augmente rien, laisse réduire', () => {
    const pos = [{ coin: 'BTC', szi: 0.2, entryPx: 50_000, openedAt: 0, funding: 0 }];
    const stopped = { ...base, stopped: true, positions: pos };
    expect(planOrders({ ...stopped, targets: tg('BTC', 0.5) })).toEqual([]);
    expect(planOrders({ ...stopped, targets: tg('BTC', 0.1) }))
      .toEqual([{ coin: 'BTC', sz: -0.1, reason: 'stop journalier', contributors: [] }]);
    expect(planOrders({ ...stopped, targets: tg('BTC', -0.3) }))
      .toEqual([{ coin: 'BTC', sz: -0.2, reason: 'solde', contributors: [] }]);
  });

  it('passe les réductions avant les augmentations ; ignore une crypto sans prix ou inconnue', () => {
    const pos = [{ coin: 'ETH', szi: 1, entryPx: 2_000, openedAt: 0, funding: 0 }];
    const targets = new Map([
      ['BTC', { coin: 'BTC', szi: 0.1, contributors: [] }],
      ['ETH', { coin: 'ETH', szi: 0.5, contributors: [] }],
      ['XYZ', { coin: 'XYZ', szi: 1, contributors: [] }],
    ]);
    expect(planOrders({ ...base, targets, positions: pos }).map((o) => o.coin)).toEqual(['ETH', 'BTC']);
  });
});
