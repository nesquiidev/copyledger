import { describe, expect, it } from 'vitest';
import {
  deflatedLine,
  formatValidationReport,
  validationReport,
  type GroupKey,
  type ValidationReport,
  type ValidationRow,
} from '../src/scoring/validation';
import { sampleMoments } from '../src/scoring/deflated';

const RUN1 = Date.UTC(2026, 11, 17, 6);
const RUN2 = Date.UTC(2026, 11, 18, 6);

type Partial7 = Partial<Omit<ValidationRow, 'address'>>;
const retenu = (address: string, o: Partial7 = {}): ValidationRow => ({
  runTime: RUN1, address, status: 'retenu', rawRank: 50, scoreRank: 50, score: 0.5, roi: null, ...o,
});
const rejete = (address: string, o: Partial7 = {}): ValidationRow => ({
  runTime: RUN1, address, status: 'rejeté', rawRank: 50, scoreRank: null, score: null, roi: null, ...o,
});
const stats = (r: ValidationReport, key: GroupKey) => r.groups.find((g) => g.key === key)!.stats;
const opts = { topN: 10, horizonDays: 7 };

/**
 * Jeu de 10 traders « top-score » (retenus, rangs par score 1 à 10, hors des 10 premiers bruts)
 * et 10 traders « top-brut » (rejetés, rangs bruts 1 à 10) : groupes disjoints.
 */
function twoGroups(scoreRois: number[], brutRois: number[], periods: { count: number; stepDays: number } = { count: 3, stepDays: 7 }): ValidationRow[] {
  // Chaque trader est répété à `count` découvertes espacées de `stepDays` jours : sa moyenne ne change pas,
  // mais le verdict exige plusieurs périodes de marché distinctes (fenêtres de 7 jours qui ne se recouvrent pas).
  const once = (runTime: number): ValidationRow[] => [
    ...scoreRois.map((roi, i) => retenu(`s${i}`, { runTime, scoreRank: i + 1, rawRank: 11 + i, roi })),
    ...brutRois.map((roi, i) => rejete(`b${i}`, { runTime, rawRank: i + 1, roi })),
  ];
  return Array.from({ length: periods.count }, (_, k) => once(RUN1 + k * periods.stepDays * 86_400_000)).flat();
}
const alt = (a: number, b: number, n = 10) => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? a : b));

describe('validationReport : groupes et unité trader', () => {
  it('moyenne d’abord par trader, puis entre traders', () => {
    // A : 0,10 puis 0,30 → 0,20 ; B : 0,00 → 0,00
    // n = 2 ; moyenne (0,20 + 0) / 2 = 0,10 ; médiane (paire) = 0,10 ; gagnants : 1 sur 2 (0 n'est pas > 0)
    const rows = [
      retenu('A', { scoreRank: 1, rawRank: 1, roi: 0.1 }),
      retenu('A', { runTime: RUN2, scoreRank: 1, rawRank: 1, roi: 0.3 }),
      retenu('B', { scoreRank: 2, rawRank: 2, roi: 0 }),
    ];
    const r = validationReport(rows, opts);
    for (const key of ['pool', 'retenus', 'top-score', 'top-brut'] as GroupKey[]) {
      const s = stats(r, key);
      expect(s.n).toBe(2);
      expect(s.mean).toBeCloseTo(0.1, 12);
      expect(s.median).toBeCloseTo(0.1, 12);
      expect(s.positiveShare).toBe(0.5);
    }
    expect(stats(r, 'rejetes')).toEqual({ n: 0, mean: null, median: null, positiveShare: null });
  });

  it('ignore les ROI null (ligne et trader entier)', () => {
    // A : 0,10, null, 0,30 → 0,20 ; C : null partout → absent ; n = 1
    const rows = [
      retenu('A', { roi: 0.1 }),
      retenu('A', { runTime: RUN2, roi: null }),
      retenu('A', { runTime: RUN2 + 1, roi: 0.3 }),
      retenu('C', { roi: null }),
    ];
    const s = stats(validationReport(rows, opts), 'pool');
    expect(s.n).toBe(1);
    expect(s.mean).toBeCloseTo(0.2, 12);
  });

  it('évalue l’appartenance à un groupe découverte par découverte', () => {
    // A : rang par score 3 (0,10) puis 15 (0,50) avec topN = 10
    // top-score : seule la 1re découverte → 0,10 ; retenus : (0,10 + 0,50) / 2 = 0,30
    const rows = [
      retenu('A', { scoreRank: 3, roi: 0.1 }),
      retenu('A', { runTime: RUN2, scoreRank: 15, roi: 0.5 }),
    ];
    const r = validationReport(rows, opts);
    expect(stats(r, 'top-score').mean).toBeCloseTo(0.1, 12);
    expect(stats(r, 'retenus').mean).toBeCloseTo(0.3, 12);
  });

  it('place les rejetés dans le témoin s’ils sont en tête du classement brut', () => {
    // R : rejeté, rang brut 2, ROI −0,20 → top-brut, rejetes, pool ; ni top-score ni retenus
    const r = validationReport([rejete('R', { rawRank: 2, roi: -0.2 })], opts);
    expect(stats(r, 'top-brut')).toEqual({ n: 1, mean: -0.2, median: -0.2, positiveShare: 0 });
    expect(stats(r, 'rejetes').n).toBe(1);
    expect(stats(r, 'pool').n).toBe(1);
    expect(stats(r, 'top-score').n).toBe(0);
    expect(stats(r, 'retenus').n).toBe(0);
  });

  it('médiane d’un effectif impair', () => {
    // valeurs triées : −0,2 ; 0,1 ; 0,4 → médiane 0,1 ; moyenne 0,3 / 3 = 0,1 ; gagnants 2 / 3
    const rows = [retenu('a', { roi: 0.4 }), retenu('b', { roi: -0.2 }), retenu('c', { roi: 0.1 })];
    const s = stats(validationReport(rows, opts), 'pool');
    expect(s.median).toBeCloseTo(0.1, 12);
    expect(s.mean).toBeCloseTo(0.1, 12);
    expect(s.positiveShare).toBeCloseTo(2 / 3, 12);
  });

  it('rend les cinq groupes dans l’ordre, avec les libellés', () => {
    const r = validationReport([], { topN: 5, horizonDays: 14 });
    expect(r.horizonDays).toBe(14);
    expect(r.groups.map((g) => g.key)).toEqual(['top-score', 'top-brut', 'retenus', 'rejetes', 'pool']);
    expect(r.groups.map((g) => g.label)).toEqual([
      'Nos 5 premiers par score (la copie)',
      'Témoin : 5 premiers du classement brut',
      'Tous les retenus',
      'Rejetés par les filtres',
      'Tout le pool',
    ]);
  });
});

describe('validationReport : corrélation de Spearman', () => {
  const eight = (rois: number[]) => rois.map((roi, i) => retenu(`t${i}`, { score: i + 1, roi }));

  it('vaut 1 quand score et ROI croissent ensemble', () => {
    const r = validationReport(eight([0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08]), opts);
    expect(r.spearman.n).toBe(8);
    expect(r.spearman.rho).toBeCloseTo(1, 12);
  });

  it('vaut −1 quand ils s’opposent', () => {
    const r = validationReport(eight([0.08, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01]), opts);
    expect(r.spearman.rho).toBeCloseTo(-1, 12);
  });

  it('est null sous 8 traders', () => {
    const r = validationReport(eight([0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07]), opts);
    expect(r.spearman).toEqual({ rho: null, n: 7 });
  });

  it('ignore les rejetés', () => {
    // un rejeté au ROI énorme ne change ni n ni rho
    const rows = [...eight([0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08]), rejete('x', { roi: 9 })];
    const r = validationReport(rows, opts);
    expect(r.spearman.n).toBe(8);
    expect(r.spearman.rho).toBeCloseTo(1, 12);
  });

  it('donne le rang moyen aux ex æquo', () => {
    // rangs des scores : 1..8 ; rangs des ROI : 1 ; 2,5 ; 2,5 ; 4..8 (moyennes 4,5 et 4,5)
    // écarts x : ±3,5 ±2,5 ±1,5 ±0,5 → Σdx² = 42
    // écarts y : −3,5 −2 −2 −0,5 0,5 1,5 2,5 3,5 → Σdy² = 41,5
    // Σdx·dy = 12,25 + 5 + 3 + 0,25 + 0,25 + 2,25 + 6,25 + 12,25 = 41,5
    // rho = 41,5 / √(42 × 41,5) = √(41,5 / 42) ≈ 0,99403
    const r = validationReport(eight([0.01, 0.02, 0.02, 0.04, 0.05, 0.06, 0.07, 0.08]), opts);
    expect(r.spearman.rho).toBeCloseTo(Math.sqrt(41.5 / 42), 12);
  });

  it('prend le score moyen d’un trader présent plusieurs jours', () => {
    // t0 : scores 9 puis 1 → moyenne 5 ; ROI moyen 0,045 (0,04 et 0,05)
    // les autres : scores 1,2,3,4,6,7,8 avec ROI 0,01..0,03, 0,04, 0,06..0,08 → ordre identique, rho = 1
    const rows = [
      retenu('t0', { score: 9, roi: 0.04 }),
      retenu('t0', { runTime: RUN2, score: 1, roi: 0.05 }),
      ...[1, 2, 3, 4, 6, 7, 8].map((s) => retenu(`u${s}`, { score: s, roi: s / 100 })),
    ];
    const r = validationReport(rows, opts);
    expect(r.spearman.n).toBe(8);
    expect(r.spearman.rho).toBeCloseTo(1, 12);
  });

  it('est null si tous les scores sont égaux (rang constant)', () => {
    const rows = Array.from({ length: 8 }, (_, i) => retenu(`t${i}`, { score: 1, roi: i / 100 }));
    expect(validationReport(rows, opts).spearman).toEqual({ rho: null, n: 8 });
  });
});

describe('validationReport : verdict', () => {
  it('le score se démarque', () => {
    // top-score : 0,09 / 0,11 alternés → moyenne 0,10, écarts ±0,01, var = 10 × 0,0001 / 9 ≈ 1,111e-4
    // top-brut : −0,01 / 0,01 → moyenne 0, même variance
    // se = √(2 × 1,111e-4 / 10) ≈ 0,00471 ; 2·se ≈ 0,0094 < diff = 0,10
    const r = validationReport(twoGroups(alt(0.09, 0.11), alt(-0.01, 0.01)), opts);
    expect(stats(r, 'top-score').n).toBe(10);
    expect(stats(r, 'top-brut').n).toBe(10);
    expect(r.diff).toBeCloseTo(0.1, 12);
    expect(r.verdict).toBe('le score se démarque');
  });

  it('le témoin fait mieux', () => {
    const r = validationReport(twoGroups(alt(-0.01, 0.01), alt(0.09, 0.11)), opts);
    expect(r.diff).toBeCloseTo(-0.1, 12);
    expect(r.verdict).toBe('le témoin fait mieux');
  });

  it('pas de différence visible', () => {
    // top-score : 0 / 0,2 → moyenne 0,10, écarts ±0,1, var = 10 × 0,01 / 9 ≈ 0,01111
    // top-brut : −0,05 / 0,15 → moyenne 0,05, même variance
    // se = √(2 × 0,01111 / 10) ≈ 0,0471 ; 2·se ≈ 0,0943 > diff = 0,05
    const r = validationReport(twoGroups(alt(0, 0.2), alt(-0.05, 0.15)), opts);
    expect(r.diff).toBeCloseTo(0.05, 12);
    expect(r.verdict).toBe('pas de différence visible');
  });

  it('trop peu de données sous 10 traders, la différence restant calculée', () => {
    // 9 traders côté score : moyenne 0,10 ; témoin 0 → diff 0,10 malgré le verdict
    const r = validationReport(twoGroups(alt(0.09, 0.11, 9).map(() => 0.1), alt(-0.01, 0.01)), opts);
    expect(stats(r, 'top-score').n).toBe(9);
    expect(r.diff).toBeCloseTo(0.1, 12);
    expect(r.verdict).toBe('trop peu de données');
  });

  it('trop peu de données tant que les mesures ne couvrent pas 3 périodes distinctes', () => {
    const score = alt(0.09, 0.11);
    const brut = alt(-0.01, 0.01);
    // une seule période : tous les ROI viennent de la même semaine de marché
    const une = validationReport(twoGroups(score, brut, { count: 1, stepDays: 7 }), opts);
    expect(une.verdict).toBe('trop peu de données');
    expect(une.diff).toBeCloseTo(0.1, 12); // l'écart reste calculé
    expect(une.warnings.some((w) => w.includes('distincte'))).toBe(true);
    // deux périodes disjointes : toujours insuffisant
    expect(validationReport(twoGroups(score, brut, { count: 2, stepDays: 7 }), opts).verdict).toBe('trop peu de données');
    // trois découvertes d'un jour d'écart : les fenêtres de 7 jours se recouvrent, c'est une seule période
    expect(validationReport(twoGroups(score, brut, { count: 3, stepDays: 1 }), opts).verdict).toBe('trop peu de données');
    // trois périodes disjointes : le verdict est rendu
    const trois = validationReport(twoGroups(score, brut, { count: 3, stepDays: 7 }), opts);
    expect(trois.verdict).toBe('le score se démarque');
    expect(trois.warnings.some((w) => w.includes('distincte'))).toBe(false);
  });

  it('variance nulle : le verdict suit le signe de la différence', () => {
    // se = 0 ; diff = 0,10 − 0 = 0,10 > 0
    expect(validationReport(twoGroups(alt(0.1, 0.1), alt(0, 0)), opts).verdict).toBe('le score se démarque');
    expect(validationReport(twoGroups(alt(0, 0), alt(0.1, 0.1)), opts).verdict).toBe('le témoin fait mieux');
  });

  it('variance nulle et différence nulle : pas de différence visible', () => {
    const r = validationReport(twoGroups(alt(0.1, 0.1), alt(0.1, 0.1)), opts);
    expect(r.diff).toBe(0);
    expect(r.verdict).toBe('pas de différence visible');
  });
});

describe('validationReport : avertissements', () => {
  const overlap = (w: string[]) => w.find((x) => x.includes('recoupent à'));

  it('signale un recoupement total', () => {
    // retenus avec rang par score = rang brut = 1..10 : les deux groupes sont identiques → 10 / 10 = 100 %
    const rows = [0, 7, 14].flatMap((d) => Array.from({ length: 10 }, (_, i) =>
      retenu(`t${i}`, { runTime: RUN1 + d * 86_400_000, scoreRank: i + 1, rawRank: i + 1, roi: i / 100 })));
    const r = validationReport(rows, opts);
    expect(overlap(r.warnings)).toContain('100 %');
    // groupes identiques : diff 0, variance non nulle → pas de différence
    expect(r.verdict).toBe('pas de différence visible');
  });

  it('signale 60 % de recoupement, pas 50 %', () => {
    // top-score : t0..t9 ; top-brut : t0..t(k−1) et des rejetés jusqu'à 10 ; commun k / min(10, 10)
    const build = (k: number) => [
      ...Array.from({ length: 10 }, (_, i) =>
        retenu(`t${i}`, { scoreRank: i + 1, rawRank: i < k ? i + 1 : 20 + i, roi: 0.01 })),
      ...Array.from({ length: 10 - k }, (_, j) => rejete(`r${j}`, { rawRank: k + j + 1, roi: 0 })),
    ];
    expect(overlap(validationReport(build(6), opts).warnings)).toContain('60 %');
    expect(overlap(validationReport(build(5), opts).warnings)).toBeUndefined();
  });

  it('signale toujours que le test suppose des groupes indépendants', () => {
    const r = validationReport(twoGroups(alt(0.09, 0.11), alt(-0.01, 0.01)), opts);
    expect(r.warnings.some((w) => w.includes('indépendants'))).toBe(true);
    expect(overlap(r.warnings)).toBeUndefined();
  });
});

describe('validationReport : rapport vide', () => {
  it('ne plante pas et conclut trop peu de données', () => {
    const r = validationReport([], opts);
    for (const g of r.groups) expect(g.stats).toEqual({ n: 0, mean: null, median: null, positiveShare: null });
    expect(r.spearman).toEqual({ rho: null, n: 0 });
    expect(r.diff).toBeNull();
    expect(r.verdict).toBe('trop peu de données');
    expect(r.warnings.some((w) => w.includes('Aucun ROI mesuré'))).toBe(true);
  });

  it('des lignes sans aucun ROI mesuré valent un rapport vide', () => {
    const r = validationReport([retenu('a'), rejete('b')], opts);
    expect(stats(r, 'pool').n).toBe(0);
    expect(r.verdict).toBe('trop peu de données');
  });
});

describe('formatValidationReport', () => {
  const meta = { generatedAt: Date.UTC(2026, 11, 31, 8), runs: 14, firstRun: RUN1, lastRun: Date.UTC(2026, 11, 30, 6), traders: 312 };

  it('écrit en-tête, tableau, corrélation, verdict, avertissements et mise en garde', () => {
    const r7 = validationReport(twoGroups(alt(0.09, 0.11), alt(-0.01, 0.01)), opts);
    const r14 = validationReport([], { topN: 10, horizonDays: 14 });
    const md = formatValidationReport([r7, r14], meta);
    expect(md).toContain('# Validation du score');
    expect(md).toContain('14 découvertes');
    expect(md).toContain('312 traders');
    expect(md).toContain('2026-12-17');
    expect(md).toContain('2026-12-30');
    expect(md).toContain('## Horizon 7 jours');
    expect(md).toContain('## Horizon 14 jours');
    expect(md).toContain('| Nos 10 premiers par score (la copie) | 10 | +10,0 % | +10,0 % | 100 % |');
    // témoin : moyenne 0, médiane 0 (−0,01 et 0,01 au centre), gagnants 5 / 10
    expect(md).toContain('| Témoin : 10 premiers du classement brut | 10 | +0,0 % | +0,0 % | 50 % |');
    expect(md).toContain('| Rejetés par les filtres | 10 |');
    expect(md).toContain('le score se démarque');
    expect(md).toContain('trop peu de données');
    expect(md).toContain('indépendants');
    expect(md).toContain('Spearman');
    // mise en garde finale
    expect(md).toContain('petit');
    expect(md).toContain('recoupent');
    expect(md).toContain('dépôts et retraits');
    expect(md).toContain('valeur moyenne du compte');
    expect(md).not.toContain('ne sont pas corrigés');
  });

  it('dit clairement qu’aucune découverte n’est enregistrée', () => {
    const md = formatValidationReport(
      [validationReport([], opts)],
      { generatedAt: meta.generatedAt, runs: 0, firstRun: null, lastRun: null, traders: 0 },
    );
    expect(md).toContain('Aucune découverte enregistrée');
    expect(md).toContain('trop peu de données');
    expect(md).toContain('dépôts et retraits');
  });
});

/**
 * Dix périodes de 7 jours qui ne se recouvrent pas. À chaque période, nos 10 premiers font « témoin + écart » :
 * le témoin reste à +1 %, l'écart varie d'une période à l'autre (sinon le Sharpe n'aurait rien à mesurer).
 */
const EXCESS = [0.05, -0.02, 0.06, 0.0, 0.07, -0.01, 0.05, 0.03, 0.06, 0.01];
function periodic(excess: number[]): ValidationRow[] {
  return excess.flatMap((e, k) => {
    const runTime = RUN1 + k * 7 * 86_400_000;
    return [
      ...alt(0.015 + e, 0.005 + e).map((roi, i) => retenu(`s${i}`, { runTime, scoreRank: i + 1, rawRank: 11 + i, roi })),
      ...Array.from({ length: 10 }, (_, i) => rejete(`b${i}`, { runTime, rawRank: i + 1, roi: 0.01 })),
    ];
  });
}

describe('validationReport : Sharpe déflaté', () => {
  it('construit la série des écarts score − témoin, une valeur par période disjointe', () => {
    const d = validationReport(periodic(EXCESS), opts).deflated!;
    const m = sampleMoments(EXCESS);
    expect(d.periods).toBe(10);
    expect(d.sr).toBeCloseTo(m.mean / m.std, 6);
  });

  it('prend en compte le nombre de variantes du score essayées, un seul par défaut', () => {
    const seul = validationReport(periodic(EXCESS), opts).deflated!;
    const beaucoup = validationReport(periodic(EXCESS), { ...opts, trials: 1000 }).deflated!;
    expect(seul.trials).toBe(1);
    expect(seul.sr0).toBe(0);
    expect(beaucoup.trials).toBe(1000);
    expect(beaucoup.dsr).toBeLessThan(seul.dsr);
  });

  it('pas assez de périodes : rien n’est calculé et le rapport le dit', () => {
    const r = validationReport(periodic(EXCESS.slice(0, 5)), opts);
    expect(r.deflated).toBeNull();
    expect(r.warnings.join(' ')).toContain('Sharpe déflaté non calculé');
    expect(r.warnings.join(' ')).toContain('5 période');
  });

  it('avertit quand « le score se démarque » mais que le Sharpe déflaté ne le confirme pas', () => {
    const r = validationReport(periodic(EXCESS), { ...opts, trials: 1000 });
    expect(r.verdict).toBe('le score se démarque'); // le verdict existant ne change pas
    expect(r.deflated!.dsr).toBeLessThan(0.95);
    expect(r.warnings.join(' ')).toContain('pas confirmé par le Sharpe déflaté');
  });

  it('pas d’avertissement de désaccord quand le Sharpe déflaté confirme', () => {
    const r = validationReport(periodic(EXCESS), opts); // un seul essai
    expect(r.deflated!.dsr).toBeGreaterThanOrEqual(0.95);
    expect(r.warnings.join(' ')).not.toContain('pas confirmé');
  });

  it('écrit le Sharpe déflaté et les variantes essayées dans le rapport', () => {
    const r = validationReport(periodic(EXCESS), { ...opts, trials: 12 });
    const md = formatValidationReport([r], { generatedAt: Date.UTC(2027, 0, 1), runs: 10, firstRun: RUN1, lastRun: RUN1, traders: 20 });
    expect(md).toContain('Sharpe déflaté');
    expect(md).toContain('12 variantes');
    expect(md).toContain('10 périodes');
  });

  it('dit la vraie cause quand la série est assez longue mais constante', () => {
    const r = validationReport(periodic(Array(10).fill(0.03)), opts);
    expect(r.deflated).toBeNull();
    const md = formatValidationReport([r], { generatedAt: Date.UTC(2027, 0, 1), runs: 10, firstRun: RUN1, lastRun: RUN1, traders: 20 });
    expect(md).toContain('Sharpe déflaté : non calculé');
    expect(md).toContain('identique');
    expect(md).not.toContain('avec un écart mesuré'); // la formulation « pas assez de périodes »
  });

  it('écrit « non calculé » quand la série est trop courte', () => {
    const r = validationReport(periodic(EXCESS.slice(0, 5)), opts);
    const md = formatValidationReport([r], { generatedAt: Date.UTC(2027, 0, 1), runs: 5, firstRun: RUN1, lastRun: RUN1, traders: 20 });
    expect(md).toContain('Sharpe déflaté : non calculé');
  });
});

describe('ROI rapportés à la valeur à la photo', () => {
  const meta = { generatedAt: Date.UTC(2027, 0, 1), runs: 3, firstRun: RUN1, lastRun: RUN2, traders: 20 };
  const rows = () => twoGroups(alt(0.1, 0.12), alt(0.01, 0.03));

  it('dit combien de mesures sont en repli, et sur combien', () => {
    const withFallback = rows().map((r, i) => (i < 2 ? { ...r, atSnapshotValue: true } : r));
    const md = formatValidationReport([validationReport(withFallback, opts)], meta);
    expect(md).toContain('2 ROI mesurés sur 60 sont rapportés à la valeur du compte à la photo');
  });

  it('n\'en parle pas quand aucune mesure n\'est en repli', () => {
    expect(validationReport(rows(), opts).warnings.join('\n')).not.toContain('sont rapportés à la valeur');
  });

  it('accorde au singulier', () => {
    const one = rows().map((r, i) => (i === 0 ? { ...r, atSnapshotValue: true } : r));
    expect(validationReport(one, opts).warnings.join('\n')).toContain('1 ROI mesuré sur 60 est rapporté à la valeur du compte à la photo');
  });
});

describe('deflatedLine', () => {
  it('rend la même ligne que le rapport, pour la page', () => {
    const r = validationReport(periodic(EXCESS), { ...opts, trials: 3 });
    const md = formatValidationReport([r], { generatedAt: 0, runs: 10, firstRun: RUN1, lastRun: RUN1, traders: 20 });
    expect(deflatedLine(r)).toContain('Sharpe déflaté de l\'écart score − témoin');
    expect(md).toContain(deflatedLine(r));
  });
});
