import { describe, expect, it } from 'vitest';
import {
  deflatedSharpe,
  expectedMaxSharpe,
  minTrackRecord,
  normCdf,
  normInv,
  probabilisticSharpe,
  sampleMoments,
} from '../src/scoring/deflated';

describe('loi normale', () => {
  it('fonction de répartition aux valeurs connues', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1.96)).toBeCloseTo(0.025, 3);
  });

  it('quantile : inverse de la répartition', () => {
    expect(normInv(0.5)).toBeCloseTo(0, 6);
    expect(normInv(0.975)).toBeCloseTo(1.96, 2);
    expect(normInv(normCdf(0.7))).toBeCloseTo(0.7, 4);
  });
});

describe('sampleMoments', () => {
  it('moyenne, écart-type (n − 1), asymétrie et aplatissement non excédentaire', () => {
    // Série symétrique : asymétrie nulle.
    const m = sampleMoments([1, 2, 3, 4, 5]);
    expect(m.mean).toBeCloseTo(3, 10);
    expect(m.std).toBeCloseTo(Math.sqrt(2.5), 10);
    expect(m.skew).toBeCloseTo(0, 10);
    // Aplatissement de la loi uniforme discrète 1..5 : m4 / m2² = 6,8 / 4 = 1,7.
    expect(m.kurt).toBeCloseTo(1.7, 10);
  });

  it('série constante : écart-type nul, moments d’ordre supérieur indéfinis', () => {
    const m = sampleMoments([2, 2, 2, 2]);
    expect(m.std).toBe(0);
    expect(m.skew).toBeNull();
    expect(m.kurt).toBeNull();
  });
});

describe('probabilisticSharpe', () => {
  it('Sharpe nul contre référence nulle : une chance sur deux', () => {
    expect(probabilisticSharpe({ sr: 0, periods: 30, skew: 0, kurt: 3 })).toBeCloseTo(0.5, 6);
  });

  it('croît avec le nombre de périodes pour un même Sharpe positif', () => {
    const at = (periods: number) => probabilisticSharpe({ sr: 0.3, periods, skew: 0, kurt: 3 });
    expect(at(10)).toBeLessThan(at(40));
    expect(at(40)).toBeLessThan(at(160));
  });

  it('une asymétrie négative et des queues épaisses réduisent la confiance', () => {
    const normal = probabilisticSharpe({ sr: 0.4, periods: 20, skew: 0, kurt: 3 });
    const risque = probabilisticSharpe({ sr: 0.4, periods: 20, skew: -1.5, kurt: 8 });
    expect(risque).toBeLessThan(normal);
  });
});

describe('expectedMaxSharpe', () => {
  it('un seul essai : aucun biais de sélection', () => {
    expect(expectedMaxSharpe(1, 1)).toBe(0);
  });

  it('100 essais d’écart-type 1 : environ 2,5 (maximum attendu de 100 tirages normaux)', () => {
    expect(expectedMaxSharpe(100, 1)).toBeCloseTo(2.534, 1);
  });

  it('croît avec le nombre d’essais', () => {
    expect(expectedMaxSharpe(5, 1)).toBeLessThan(expectedMaxSharpe(50, 1));
  });
});

describe('minTrackRecord', () => {
  it('Sharpe 0,5 par période, rendements normaux : environ 13 périodes pour 95 %', () => {
    expect(minTrackRecord({ sr: 0.5, skew: 0, kurt: 3 }, 0.95)).toBeCloseTo(13.18, 1);
  });

  it('Sharpe nul ou négatif : jamais atteignable', () => {
    expect(minTrackRecord({ sr: 0, skew: 0, kurt: 3 }, 0.95)).toBeNull();
    expect(minTrackRecord({ sr: -0.2, skew: 0, kurt: 3 }, 0.95)).toBeNull();
  });
});

describe('deflatedSharpe', () => {
  // Écarts par période : moyenne positive, bruit modéré.
  const series = [0.04, 0.01, 0.06, -0.02, 0.05, 0.03, 0.00, 0.07, 0.02, 0.04];

  it('un seul essai : le Sharpe déflaté égale le Sharpe probabiliste', () => {
    const d = deflatedSharpe(series, 1)!;
    expect(d.trials).toBe(1);
    expect(d.sr0).toBe(0);
    expect(d.dsr).toBeCloseTo(d.psr, 10);
    expect(d.periods).toBe(10);
  });

  it('plus d’essais, moins de confiance', () => {
    const one = deflatedSharpe(series, 1)!;
    const many = deflatedSharpe(series, 50)!;
    expect(many.sr0).toBeGreaterThan(0);
    expect(many.dsr).toBeLessThan(one.dsr);
  });

  it('série trop courte pour des moments fiables : null', () => {
    expect(deflatedSharpe([0.1, 0.2, 0.1], 1)).toBeNull();
  });

  it('série constante : écart-type nul, rien à calculer', () => {
    expect(deflatedSharpe(Array(10).fill(0.02), 1)).toBeNull();
  });

  it('expose le Sharpe par période et la durée minimale requise', () => {
    const d = deflatedSharpe(series, 1)!;
    const m = sampleMoments(series);
    expect(d.sr).toBeCloseTo(m.mean / m.std, 10);
    expect(d.minPeriods).not.toBeNull();
  });
});
