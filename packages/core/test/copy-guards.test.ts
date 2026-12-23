import { describe, expect, it } from 'vitest';
import { bookDepthSz, bookDepthUsd, bookMid, capNet, capPerCoin, sidelineReason, splitOrder, truncSz, type Target } from '../src/copy';

const book = {
  bids: [{ px: 99.5, sz: 10 }, { px: 99, sz: 10 }, { px: 98, sz: 100 }],
  asks: [{ px: 100.5, sz: 10 }, { px: 101, sz: 10 }, { px: 102, sz: 100 }],
};

describe('garde-fous', () => {
  it('sépare la partie qui réduit de celle qui ouvre', () => {
    expect(splitOrder(0, 2)).toEqual({ close: 0, open: 2 });
    expect(splitOrder(1, 2)).toEqual({ close: 0, open: 2 });
    expect(splitOrder(3, -2)).toEqual({ close: -2, open: 0 });
    expect(splitOrder(1, -3)).toEqual({ close: -1, open: -2 });
    // bruit de virgule flottante : fermer exactement une position n'ouvre rien
    expect(splitOrder(-5.54, 5.5400000000000009)).toEqual({ close: 5.5400000000000009, open: 0 });
    expect(splitOrder(7.87, -7.870000000000001).open).toBe(0);
    expect(splitOrder(1, -1.001).open).toBeCloseTo(-0.001); // un vrai dépassement reste une ouverture
    expect(splitOrder(-1, 3)).toEqual({ close: 1, open: 2 });
  });

  it('mesure la profondeur du carnet côté exécution, à ±1 % du prix moyen', () => {
    const mid = bookMid(book)!;
    expect(mid).toBe(100);
    expect(bookDepthUsd(book, true, mid, 0.01)).toBe(100.5 * 10 + 101 * 10);
    expect(bookDepthUsd(book, false, mid, 0.01)).toBe(99.5 * 10 + 99 * 10);
    expect(bookMid({ bids: [], asks: book.asks })).toBeNull();
  });

  it('mesure la quantité en coins du côté exécuté, à ±1 % du prix moyen', () => {
    const mid = bookMid(book)!;
    expect(bookDepthSz(book, true, mid, 0.01)).toBe(20);
    expect(bookDepthSz(book, false, mid, 0.01)).toBe(20);
    expect(bookDepthSz(book, true, mid, 0.05)).toBe(120);
    expect(bookDepthSz({ bids: [], asks: [] }, true, 100, 0.01)).toBe(0);
  });

  it('ne rend jamais -0 en tronquant', () => {
    expect(Object.is(truncSz(-0.0001, 2), 0)).toBe(true);
    expect(Object.is(truncSz(-0, 2), 0)).toBe(true);
    expect(truncSz(-0.129, 2)).toBe(-0.12);
  });

  it('tronque une taille vers zéro', () => {
    expect(truncSz(0.129, 2)).toBe(0.12);
    expect(truncSz(-0.129, 2)).toBe(-0.12);
    expect(truncSz(0.1 + 0.2, 1)).toBe(0.3);
    expect(truncSz(50.001 / 50_000, 5)).toBe(0.001);
  });

  it('plafonne la cible de chaque crypto', () => {
    const targets = new Map<string, Target>([
      ['BTC', { coin: 'BTC', szi: 0.1, contributors: [] }],
      ['ETH', { coin: 'ETH', szi: -1, contributors: [] }],
    ]);
    expect(capPerCoin(targets, { BTC: 50_000, ETH: 2_000 }, 3_000)).toEqual(['BTC']);
    expect(targets.get('BTC')!.szi).toBeCloseTo(0.06);
    expect(targets.get('ETH')!.szi).toBe(-1);
  });

  it('plafonne l\'exposition nette en réduisant le côté dominant', () => {
    const targets = new Map<string, Target>([
      ['BTC', { coin: 'BTC', szi: -0.1, contributors: [] }], // short 5 000 $
      ['ETH', { coin: 'ETH', szi: -1, contributors: [] }], // short 2 000 $
      ['SOL', { coin: 'SOL', szi: 10, contributors: [] }], // long 1 000 $
    ]);
    // net = −6 000 $ ; plafond 3 000 $ : le côté short passe de 7 000 à 4 000 $ (facteur 4/7)
    expect(capNet(targets, { BTC: 50_000, ETH: 2_000, SOL: 100 }, 3_000)).toBeCloseTo(4 / 7);
    expect(targets.get('BTC')!.szi).toBeCloseTo(-0.1 * 4 / 7);
    expect(targets.get('ETH')!.szi).toBeCloseTo(-4 / 7);
    expect(targets.get('SOL')!.szi).toBe(10);
  });

  it('ne touche à rien sous le plafond net, ni sans prix', () => {
    const targets = new Map<string, Target>([
      ['BTC', { coin: 'BTC', szi: -0.1, contributors: [] }],
      ['SOL', { coin: 'SOL', szi: 40, contributors: [] }],
    ]);
    expect(capNet(targets, { BTC: 50_000, SOL: 100 }, 3_000)).toBeNull(); // net = −1 000 $
    expect(capNet(new Map([['XYZ', { coin: 'XYZ', szi: -5, contributors: [] }]]), {}, 0)).toBeNull();
    expect(targets.get('BTC')!.szi).toBe(-0.1);
  });

  it('un plafond net nul supprime tout le côté dominant au-delà de l\'autre', () => {
    const targets = new Map<string, Target>([
      ['BTC', { coin: 'BTC', szi: -0.1, contributors: [] }], // short 5 000 $
      ['SOL', { coin: 'SOL', szi: 10, contributors: [] }], // long 1 000 $
    ]);
    expect(capNet(targets, { BTC: 50_000, SOL: 100 }, 0)).toBeCloseTo(0.2);
    expect(targets.get('BTC')!.szi).toBeCloseTo(-0.02);
  });

  it('met de côté un trader en forte perte ou au levier extrême', () => {
    const base = { maxDayDrop: 0.25, maxLeverage: 15 };
    expect(sidelineReason({ ...base, startValue: 1_000_000, value: 800_000, exposure: 1e6 })).toBeNull();
    expect(sidelineReason({ ...base, startValue: 1_000_000, value: 700_000, exposure: 1e6 }))
      .toBe('compte perps en baisse de 30 % depuis le début du jour');
    expect(sidelineReason({ ...base, startValue: 0, value: 100_000, exposure: 1_600_000 })).toBe('levier effectif de 16,0×');
    expect(sidelineReason({ ...base, startValue: 0, value: 0, exposure: 1e6 })).toBeNull();
  });
});
