import { describe, expect, it } from 'vitest';
import { simulateMarketOrder } from '../src/copy/fill';

const book = {
  bids: [{ px: 99, sz: 1 }, { px: 98, sz: 2 }],
  asks: [{ px: 101, sz: 1 }, { px: 102, sz: 2 }],
};

describe('simulateMarketOrder', () => {
  it('achat rempli sur le premier niveau', () => {
    const f = simulateMarketOrder(book, 0.5, 0.001)!;
    expect(f.sz).toBe(0.5);
    expect(f.avgPx).toBe(101);
    expect(f.midPx).toBe(100);
    expect(f.slippage).toBeCloseTo(0.5);
    expect(f.fee).toBeCloseTo(0.0505);
    expect(f.partial).toBe(false);
  });

  it('achat sur plusieurs niveaux : prix moyen et glissement', () => {
    const f = simulateMarketOrder(book, 2, 0.001)!;
    expect(f.avgPx).toBeCloseTo(101.5);
    expect(f.slippage).toBeCloseTo(3);
    expect(f.fee).toBeCloseTo(0.203);
  });

  it('vente plus grosse que le carnet : exécution partielle', () => {
    const f = simulateMarketOrder(book, -4, 0.001)!;
    expect(f.sz).toBe(-3);
    expect(f.avgPx).toBeCloseTo(295 / 3);
    expect(f.slippage).toBeCloseTo(5);
    expect(f.partial).toBe(true);
  });

  it('renvoie null sans contrepartie ou pour une taille nulle', () => {
    expect(simulateMarketOrder({ bids: book.bids, asks: [] }, 1, 0.001)).toBeNull();
    expect(simulateMarketOrder(book, 0, 0.001)).toBeNull();
  });

  it('niveaux vides (taille 0) : aucun ordre plutôt qu\'un prix NaN', () => {
    expect(simulateMarketOrder({ bids: [{ px: 99, sz: 0 }], asks: [{ px: 101, sz: 0 }] }, 1, 0.001)).toBeNull();
  });
});
