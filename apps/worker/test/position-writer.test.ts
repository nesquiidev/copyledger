import { describe, expect, it, vi } from 'vitest';
import type { Position } from '@copyledger/core/types';
import { createPositionWriter } from '../src/position-writer';

const p = (coin: string, szi: number, positionValue = 1): Position => ({
  coin, szi, entryPx: 1, leverage: 1, positionValue, unrealizedPnl: 0, liquidationPx: null,
});

describe('createPositionWriter', () => {
  it('écrit tout de suite un vrai changement, et au plus toutes les 30 s une simple variation de prix', () => {
    const write = vi.fn();
    const w = createPositionWriter(write);
    w('0xa', [p('BTC', 1)], 0);
    w('0xa', [p('BTC', 1, 2)], 5_000); // seul le prix a bougé
    expect(write).toHaveBeenCalledTimes(1);
    w('0xa', [p('BTC', 2, 4)], 10_000); // la taille a changé
    expect(write).toHaveBeenCalledTimes(2);
    w('0xa', [p('BTC', 2, 5)], 39_999);
    expect(write).toHaveBeenCalledTimes(2);
    w('0xa', [p('BTC', 2, 5)], 40_000);
    expect(write).toHaveBeenLastCalledWith('0xa', [p('BTC', 2, 5)], 40_000);
    w('0xa', [], 41_000); // tout fermé
    expect(write).toHaveBeenCalledTimes(4);
  });

  it('suit chaque wallet séparément', () => {
    const write = vi.fn();
    const w = createPositionWriter(write);
    w('0xa', [p('BTC', 1)], 0);
    w('0xb', [p('BTC', 1)], 0);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
