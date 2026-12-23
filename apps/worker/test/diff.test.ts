import { describe, expect, it } from 'vitest';
import { Aggregator, diffPosition } from '../src/diff';
import type { Position } from '@copyledger/core/types';

const p = (szi: number, upnl = 0): Position => ({
  coin: 'BTC', szi, entryPx: 100, leverage: 10, positionValue: Math.abs(szi) * 100, unrealizedPnl: upnl, liquidationPx: null,
});

describe('diffPosition', () => {
  it('OPEN', () => {
    expect(diffPosition('0xa', 'BTC', null, p(2), 0.1, 5)).toEqual({
      type: 'OPEN', address: '0xa', coin: 'BTC', side: 'LONG', sizeUsd: 200, prevSzi: 0, newSzi: 2,
      leverage: 10, entryPx: 100, pnl: null, time: 5,
    });
  });
  it('CLOSE avec le PnL latent d’avant', () => {
    expect(diffPosition('0xa', 'BTC', p(-3, 42), null, 0.1, 5)).toMatchObject({
      type: 'CLOSE', side: 'SHORT', sizeUsd: 300, prevSzi: -3, newSzi: 0, pnl: 42,
    });
  });
  it('INCREASE au-dessus du seuil, rien en dessous', () => {
    expect(diffPosition('0xa', 'BTC', p(10), p(12), 0.1, 5)).toMatchObject({ type: 'INCREASE', sizeUsd: 1200 });
    expect(diffPosition('0xa', 'BTC', p(10), p(10.5), 0.1, 5)).toBeNull();
  });
  it('DECREASE avec la part de PnL réalisée', () => {
    expect(diffPosition('0xa', 'BTC', p(10, 100), p(5), 0.1, 5)).toMatchObject({ type: 'DECREASE', pnl: 50 });
  });
  it('FLIP', () => {
    expect(diffPosition('0xa', 'BTC', p(2, -7), p(-1), 0.1, 5)).toMatchObject({ type: 'FLIP', side: 'SHORT', pnl: -7 });
  });
  it('rien si les deux états sont vides', () => {
    expect(diffPosition('0xa', 'BTC', null, null, 0.1, 5)).toBeNull();
  });
});

describe('Aggregator', () => {
  it('regroupe les changements dans la fenêtre et garde le premier état', () => {
    const a = new Aggregator(5000, 0.1);
    a.push('0xa', 'BTC', null, p(1), 0);
    a.push('0xa', 'BTC', p(1), p(2), 2000);
    expect(a.flush(4999)).toEqual([]);
    const out = a.flush(5000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'OPEN', newSzi: 2, prevSzi: 0 });
    expect(a.pendingCount()).toBe(0);
  });
  it('transforme une clôture en LIQUIDATION si elle a été signalée', () => {
    const a = new Aggregator(5000, 0.1);
    a.markLiquidation('0xa', 'BTC', 0);
    a.push('0xa', 'BTC', p(1), null, 100);
    expect(a.flush(5100)[0]?.type).toBe('LIQUIDATION');
  });
  it('ignore un aller-retour qui revient à l’état initial', () => {
    const a = new Aggregator(5000, 0.1);
    a.push('0xa', 'BTC', p(1), p(2), 0);
    a.push('0xa', 'BTC', p(2), p(1), 1000);
    expect(a.flush(5000)).toEqual([]);
  });
});

describe('Aggregator — référence du dernier état signalé', () => {
  const W = 5000;
  /** Applique une suite d'états observés, chacun dans sa propre fenêtre, et renvoie les événements. */
  function run(a: Aggregator, sizes: number[], start = 0) {
    const out = [];
    let t = start;
    for (let i = 1; i < sizes.length; i++) {
      const b = sizes[i - 1]!;
      const c = sizes[i]!;
      a.push('0xa', 'BTC', b === 0 ? null : p(b), c === 0 ? null : p(c), t);
      t += W;
      out.push(...a.flush(t));
    }
    return out;
  }

  it('cumule des tranches de +3 % jusqu’à franchir le seuil', () => {
    const a = new Aggregator(W, 0.1);
    const sizes = [100];
    for (let i = 0; i < 20; i++) sizes.push(sizes[sizes.length - 1]! * 1.03);
    const out = run(a, sizes);
    // référence 100 → 1,03^4 ≈ 112,6 (INCREASE) → … chaque fois ≥ 10 % au-dessus de la dernière référence
    expect(out.every((e) => e.type === 'INCREASE')).toBe(true);
    expect(out[0]).toMatchObject({ prevSzi: 100 });
    expect(out[0]!.newSzi).toBeCloseTo(100 * 1.03 ** 4);
    expect(out).toHaveLength(5); // 1,03^4, ^8, ^12, ^16, ^20
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.prevSzi).toBeCloseTo(out[i - 1]!.newSzi!);
      expect(out[i]!.newSzi! / out[i]!.prevSzi! - 1).toBeGreaterThanOrEqual(0.1);
    }
  });

  it('une seule hausse de 9 % ne déclenche rien, la suivante cumulée oui', () => {
    const a = new Aggregator(W, 0.1);
    expect(run(a, [100, 103, 106, 109])).toEqual([]);
    expect(run(a, [109, 112], 100_000)).toMatchObject([{ type: 'INCREASE', prevSzi: 100, newSzi: 112 }]);
  });

  it('CLOSE porte la taille de la dernière position signalée, pas la dernière tranche', () => {
    const a = new Aggregator(W, 0.1);
    const out = run(a, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 95, 0]);
    const close = out.at(-1)!;
    expect(close.type).toBe('CLOSE');
    const lastReported = out.at(-2)!;
    expect(close.prevSzi).toBe(lastReported.newSzi);
    expect(close.sizeUsd).toBe(100 * 100);
  });

  it('fermeture par tranches : CLOSE ≈ la position signalée en dernier', () => {
    const a = new Aggregator(W, 0.1);
    const out = run(a, [100, 97, 94, 0]);
    expect(out).toMatchObject([{ type: 'CLOSE', prevSzi: 100, sizeUsd: 10_000 }]);
  });

  it('forget oublie la référence et les changements en attente du wallet', () => {
    const a = new Aggregator(W, 0.1);
    run(a, [100, 95]); // pas d'événement : référence 100
    a.push('0xa', 'BTC', p(95), p(90), 50_000);
    a.forget('0xa');
    expect(a.pendingCount()).toBe(0);
    a.push('0xa', 'BTC', p(90), null, 60_000);
    expect(a.flush(70_000)).toMatchObject([{ type: 'CLOSE', prevSzi: 90, sizeUsd: 9000 }]);
  });

  it('PnL de clôture estimé avec le dernier PnL latent observé', () => {
    const a = new Aggregator(W, 0.1);
    a.push('0xa', 'BTC', p(100, 0), p(95, 190), 0); // 2 $ par unité
    a.flush(W);
    a.push('0xa', 'BTC', p(95, 190), null, 10_000);
    expect(a.flush(20_000)).toMatchObject([{ type: 'CLOSE', prevSzi: 100, pnl: 200 }]);
  });
});

describe('Aggregator.drain', () => {
  it('émet les changements en attente sans attendre la fin de la fenêtre', () => {
    const a = new Aggregator(5000, 0.1);
    a.push('0xa', 'BTC', null, p(1), 0);
    expect(a.flush(10)).toEqual([]);
    expect(a.drain(10)).toMatchObject([{ type: 'OPEN', time: 10 }]);
    expect(a.pendingCount()).toBe(0);
  });
});
