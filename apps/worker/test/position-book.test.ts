import { describe, expect, it, vi } from 'vitest';
import { Aggregator } from '../src/diff';
import { PositionBook } from '../src/position-book';
import type { Position } from '@copyledger/core/types';

const p = (coin: string, szi: number): Position => ({
  coin, szi, entryPx: 1, leverage: 1, positionValue: Math.abs(szi), unrealizedPnl: 0, liquidationPx: null,
});

describe('PositionBook', () => {
  it('le premier état sert de référence sans événement', () => {
    const agg = new Aggregator(0, 0.1);
    const persist = vi.fn();
    const book = new PositionBook(agg, persist);
    book.update('0xa', [p('BTC', 1)], 1);
    expect(persist).toHaveBeenCalledWith('0xa', [p('BTC', 1)], 1);
    expect(agg.flush(10)).toEqual([]);
  });
  it('les états suivants produisent des événements par coin', () => {
    const agg = new Aggregator(0, 0.1);
    const book = new PositionBook(agg, () => {});
    book.update('0xa', [p('BTC', 1)], 1);
    book.update('0xa', [p('ETH', -2)], 2);
    const types = agg.flush(3).map((e) => `${e.type}:${e.coin}`).sort();
    expect(types).toEqual(['CLOSE:BTC', 'OPEN:ETH']);
  });
  it('forget remet le wallet en attente de référence', () => {
    const agg = new Aggregator(0, 0.1);
    const book = new PositionBook(agg, () => {});
    book.update('0xa', [p('BTC', 1)], 1);
    book.forget('0xa');
    expect(book.has('0xa')).toBe(false);
    book.update('0xa', [], 2);
    expect(agg.flush(3)).toEqual([]);
  });
  it('un échec de persistance ne perd pas l’événement', () => {
    const agg = new Aggregator(0, 0.1);
    let fail = false;
    const book = new PositionBook(agg, () => {
      if (fail) throw new Error('sqlite');
    });
    book.update('0xa', [p('BTC', 1)], 1);
    fail = true;
    expect(() => book.update('0xa', [], 2)).toThrow('sqlite');
    expect(agg.flush(3).map((e) => `${e.type}:${e.coin}`)).toEqual(['CLOSE:BTC']);
  });
});

describe('PositionBook et référence signalée', () => {
  it('forget oublie aussi la référence de l’agrégateur', () => {
    const agg = new Aggregator(0, 0.1);
    const book = new PositionBook(agg, () => {});
    book.update('0xa', [p('BTC', 100)], 1);
    book.update('0xa', [p('BTC', 95)], 2);
    expect(agg.flush(3)).toEqual([]); // −5 % : sous le seuil, référence 100
    book.forget('0xa');
    book.update('0xa', [p('BTC', 95)], 4); // nouvelle référence
    book.update('0xa', [], 5);
    expect(agg.flush(6)).toMatchObject([{ type: 'CLOSE', prevSzi: 95, sizeUsd: 95 }]);
  });
});
