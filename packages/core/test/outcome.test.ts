import { describe, expect, it } from 'vitest';
import { interpolateAt, measureOutcome, OUTCOME_MAX_GAP_MS } from '../src/scoring/outcome';
import type { HistoryPoint, PerpHistory } from '../src/types';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const pts = [
  { time: 0, value: 0 },
  { time: 10, value: 100 },
  { time: 30, value: 300 },
];
// Seule la série pnl sert à la mesure ; accountValue reste vide pour le prouver.
const hist = (pnl: HistoryPoint[]): PerpHistory => ({ accountValue: [], pnl });

describe('OUTCOME_MAX_GAP_MS', () => {
  it('vaut 36 heures', () => {
    expect(OUTCOME_MAX_GAP_MS).toBe(36 * HOUR);
  });
});

describe('interpolateAt', () => {
  it('rend la valeur exacte et un écart nul sur un point', () => {
    expect(interpolateAt(pts, 10)).toEqual({ value: 100, gapMs: 0 });
  });

  it('interpole linéairement entre deux points', () => {
    // 100 + (20 − 10) / (30 − 10) × (300 − 100) = 200 ; écart 30 − 10 = 20
    expect(interpolateAt(pts, 20)).toEqual({ value: 200, gapMs: 20 });
  });

  it('rend null hors de la série', () => {
    expect(interpolateAt(pts, -1)).toBeNull();
    expect(interpolateAt(pts, 31)).toBeNull();
  });

  it('accepte les bornes de la série', () => {
    expect(interpolateAt(pts, 0)).toEqual({ value: 0, gapMs: 0 });
    expect(interpolateAt(pts, 30)).toEqual({ value: 300, gapMs: 0 });
  });

  it('rend null pour une série vide', () => {
    expect(interpolateAt([], 0)).toBeNull();
  });

  it('gère une série d’un seul point', () => {
    expect(interpolateAt([{ time: 5, value: 7 }], 5)).toEqual({ value: 7, gapMs: 0 });
    expect(interpolateAt([{ time: 5, value: 7 }], 6)).toBeNull();
  });
});

describe('measureOutcome', () => {
  // La base et l'échéance se lisent sur la MÊME série : le gain cumulé d'Hyperliquid repart de zéro au début de
  // chaque fenêtre téléchargée, seule la différence entre deux points d'une même série a un sens.
  const base = { time: 0, value: 1000 };
  const at = (days: number, value: number): HistoryPoint => ({ time: days * DAY, value });

  it('calcule un ROI positif par interpolation', () => {
    // pnl(0) = 100 ; pnl(7 j) = 150 + (7 − 6,75) / (7,25 − 6,75) × (250 − 150) = 200
    // gain = 200 − 100 = 100 ; ROI = 100 / 1000 = 0,1
    const r = measureOutcome(hist([at(0, 100), at(6.75, 150), at(7.25, 250)]), base, 7);
    expect(r.status).toBe('ok');
    expect(r.note).toBeNull();
    expect(r.pnl).toBeCloseTo(100, 9);
    expect(r.roi).toBeCloseTo(0.1, 12);
  });

  it('ne dépend pas de l\'origine du gain cumulé de la série téléchargée', () => {
    const serie = [at(0, 100), at(6.75, 150), at(7.25, 250)];
    const decalee = serie.map((p) => ({ ...p, value: p.value + 5000 }));
    expect(measureOutcome(hist(decalee), base, 7).roi).toBeCloseTo(0.1, 12);
    expect(measureOutcome(hist(decalee), base, 7).pnl).toBeCloseTo(100, 9);
  });

  it('calcule un ROI négatif', () => {
    // pnl(0) = 100 ; pnl(7 j) = 0 + 0,5 × 100 = 50 ; gain = −50 ; ROI = −0,05
    const r = measureOutcome(hist([at(0, 100), at(6.75, 0), at(7.25, 100)]), base, 7);
    expect(r.status).toBe('ok');
    expect(r.pnl).toBeCloseTo(-50, 9);
    expect(r.roi).toBeCloseTo(-0.05, 12);
  });

  it('refuse des points trop espacés autour de l\'échéance', () => {
    // 6 j et 8 j : écart 48 h > 36 h
    const r = measureOutcome(hist([at(0, 100), at(6, 0), at(8, 100)]), base, 7);
    expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
    expect(r.note).toContain('espacés');
  });

  it('refuse des points trop espacés autour de la base', () => {
    // la base (t = 0) tombe entre −1 j et +1 j : écart 48 h > 36 h
    const r = measureOutcome(hist([at(-1, 0), at(1, 100), at(6.9, 150), at(7.1, 250)]), base, 7);
    expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
    expect(r.note).toContain('espacés');
  });

  it('accepte un écart d\'exactement 36 h', () => {
    // 6,25 j et 7,75 j : écart 1,5 j = 36 h (la limite n'est pas dépassée)
    // pnl(7 j) = 100 + 0,5 × (300 − 100) = 200 ; pnl(0) = 100 ; gain 100 ; ROI 0,1
    const r = measureOutcome(hist([at(0, 100), at(6.25, 100), at(7.75, 300)]), base, 7);
    expect(r.status).toBe('ok');
    expect(r.roi).toBeCloseTo(0.1, 12);
  });

  it('refuse un historique qui s\'arrête avant l\'échéance', () => {
    const r = measureOutcome(hist([at(0, 100), at(6, 200)]), base, 7);
    expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
    expect(r.note).toContain('couvre');
  });

  it('refuse un historique qui commence après la base', () => {
    const r = measureOutcome(hist([at(1, 200), at(7.5, 300)]), base, 7);
    expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
    expect(r.note).toContain('couvre');
  });

  it('refuse un historique pnl vide', () => {
    const r = measureOutcome(hist([]), base, 7);
    expect(r.status).toBe('non mesurable');
    expect(r.note).toContain('couvre');
  });

  it('refuse une valeur de base nulle ou négative', () => {
    const h = hist([at(0, 100), at(6.75, 150), at(7.25, 250)]);
    for (const value of [0, -5]) {
      const r = measureOutcome(h, { ...base, value }, 7);
      expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
      expect(r.note).toContain('valeur');
    }
  });

  it('mesure à 14 jours avec une base qui ne part pas de zéro', () => {
    // base.time = 1000 ; pnl(base) = 10 ; échéance 1000 + 14 j, au milieu de 13,9 j et 14,1 j
    // pnl(14 j) = 40 + 0,5 × (60 − 40) = 50 ; gain = 50 − 10 = 40 ; ROI = 40 / 500 = 0,08
    const t0 = 1000;
    const r = measureOutcome(
      hist([{ time: t0, value: 10 }, { time: t0 + 13.9 * DAY, value: 40 }, { time: t0 + 14.1 * DAY, value: 60 }]),
      { time: t0, value: 500 },
      14,
    );
    expect(r.status).toBe('ok');
    expect(r.pnl).toBeCloseTo(40, 9);
    expect(r.roi).toBeCloseTo(0.08, 12);
  });

  it('prend directement les points situés exactement sur la base et sur l\'échéance', () => {
    // pnl(0) = 100 ; pnl(7 j) = 300 ; gain = 200 ; ROI = 0,2
    const r = measureOutcome(hist([at(0, 100), at(7, 300)]), base, 7);
    expect(r).toEqual({ status: 'ok', roi: 0.2, pnl: 200, note: null });
  });

  it('suit des points à pas irréguliers (7 h puis 26 h)', () => {
    // Points : 0 → 100, 6 j → 100, 6 j + 7 h → 170, 6 j + 33 h → 430 (pas de 7 h puis de 26 h)
    // Échéance 7 j = 6 j + 24 h, entre 6 j + 7 h et 6 j + 33 h (écart 26 h ≤ 36 h)
    // pnl = 170 + (24 − 7) / 26 × (430 − 170) = 340 ; gain = 340 − 100 = 240 ; ROI 0,24
    const r = measureOutcome(
      hist([at(0, 100), { time: 6 * DAY, value: 100 }, { time: 6 * DAY + 7 * HOUR, value: 170 }, { time: 6 * DAY + 33 * HOUR, value: 430 }]),
      base,
      7,
    );
    expect(r.status).toBe('ok');
    expect(r.pnl).toBeCloseTo(240, 9);
    expect(r.roi).toBeCloseTo(0.24, 12);
  });
});

describe('measureOutcome : capital moyen du compte', () => {
  // Le gain cumulé exclut les dépôts et retraits, mais le diviser par la valeur du compte à la photo fausse le ROI
  // d'un trader dont le capital change beaucoup pendant la fenêtre : un retrait de 80 % gonflerait ou écraserait l'écart.
  const base = { time: 0, value: 1000 };
  const at = (days: number, value: number): HistoryPoint => ({ time: days * DAY, value });
  const daily = (values: number[]): HistoryPoint[] => values.map((v, d) => at(d, v));
  const withValue = (pnl: HistoryPoint[], accountValue: HistoryPoint[]): PerpHistory => ({ accountValue, pnl });
  const gain100 = [at(0, 0), at(7, 100)];

  it('divise par la valeur moyenne du compte sur la fenêtre quand on le demande', () => {
    // Retrait au premier jour : 1000 → 200, puis 200 jusqu'au 7e jour. Aire : (1000 + 200) / 2 × 1 + 200 × 6 = 1800.
    // Valeur moyenne = 1800 / 7 ; ROI = 100 / (1800 / 7) = 0,3889 (contre 0,1 sur la valeur de départ).
    const h = withValue(gain100, daily([1000, 200, 200, 200, 200, 200, 200, 200]));
    const r = measureOutcome(h, base, 7, { capital: 'average' });
    expect(r.status).toBe('ok');
    expect(r.note).toBeNull();
    expect(r.pnl).toBeCloseTo(100, 9);
    expect(r.roi).toBeCloseTo(100 / (1800 / 7), 9);
  });

  it('valeur de départ par défaut : la série de valeur du compte est ignorée', () => {
    const h = withValue(gain100, daily([1000, 200, 200, 200, 200, 200, 200, 200]));
    expect(measureOutcome(h, base, 7).roi).toBeCloseTo(0.1, 12);
    expect(measureOutcome(h, base, 7, { capital: 'start' }).roi).toBeCloseTo(0.1, 12);
  });

  it('capital constant : même ROI que sur la valeur de départ', () => {
    const h = withValue(gain100, daily([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]));
    expect(measureOutcome(h, base, 7, { capital: 'average' }).roi).toBeCloseTo(0.1, 12);
  });

  it('ne compte que la fenêtre [base, échéance] : les points d\'avant et d\'après sont ignorés', () => {
    // Avant la base le compte vaut 10 000 et après l'échéance 3 000 (valeurs différentes pour qu'une erreur ne s'annule pas) : cela ne doit pas peser dans la moyenne.
    const h = withValue(gain100, [at(-1, 10_000), ...daily([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]), at(8, 3_000)]);
    expect(measureOutcome(h, base, 7, { capital: 'average' }).roi).toBeCloseTo(0.1, 12);
  });

  it('interpole les bornes quand la base et l\'échéance tombent entre deux points', () => {
    // Points aux demi-jours : la base (0) et l'échéance (7) tombent entre deux points. Valeur(t) = 600 + 200 t,
    // une droite : la moyenne sur [0, 7] est la valeur au milieu (3,5 j) = 1300.
    const h = withValue(gain100, [at(-0.5, 500), at(0.5, 700), at(1.5, 900), at(2.5, 1100), at(3.5, 1300), at(4.5, 1500), at(5.5, 1700), at(6.5, 1900), at(7.5, 2100)]);
    expect(measureOutcome(h, base, 7, { capital: 'average' }).roi).toBeCloseTo(100 / 1300, 9);
  });

  it('retombe sur la valeur de départ, et le dit, si la série de valeur du compte est absente', () => {
    const r = measureOutcome(withValue(gain100, []), base, 7, { capital: 'average' });
    expect(r.status).toBe('ok');
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('retombe sur la valeur de départ si la série de valeur ne couvre pas toute la fenêtre', () => {
    const r = measureOutcome(withValue(gain100, daily([1000, 200, 200, 200, 200, 200])), base, 7, { capital: 'average' });
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('retombe sur la valeur de départ si deux points de la série de valeur sont trop espacés', () => {
    // 0, 1 puis 5 jours : trou de 4 jours au milieu de la fenêtre
    const h = withValue(gain100, [at(0, 1000), at(1, 200), at(5, 200), at(6, 200), at(7, 200)]);
    const r = measureOutcome(h, base, 7, { capital: 'average' });
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('détecte un trou qui suit un point posé exactement sur la base', () => {
    // Un point tombe pile sur la base (jour 0) ; le suivant est 5 jours plus tard : le compte n'est pas observé entre les deux.
    const h = withValue(gain100, [at(0, 1000), at(5, 10), at(6, 10), at(7, 10)]);
    const r = measureOutcome(h, base, 7, { capital: 'average' });
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('détecte un trou qui précède un point posé exactement sur l\'échéance', () => {
    const h = withValue(gain100, [at(0, 1000), at(1, 1000), at(2, 1000), at(7, 1000)]);
    const r = measureOutcome(h, base, 7, { capital: 'average' });
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('accepte des points posés exactement sur la base et l\'échéance quand le pas reste serré', () => {
    const h = withValue(gain100, daily([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]));
    expect(measureOutcome(h, base, 7, { capital: 'average' }).note).toBeNull();
  });

  it('retombe sur la valeur de départ si la valeur moyenne n\'est pas positive', () => {
    const r = measureOutcome(withValue(gain100, daily([0, 0, 0, 0, 0, 0, 0, 0])), base, 7, { capital: 'average' });
    expect(r.roi).toBeCloseTo(0.1, 12);
    expect(r.note).toContain('photo');
  });

  it('une mesure non mesurable le reste, quelle que soit la base de capital', () => {
    const r = measureOutcome(withValue([at(0, 100)], daily([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000])), base, 7, { capital: 'average' });
    expect(r).toMatchObject({ status: 'non mesurable', roi: null, pnl: null });
  });
});
