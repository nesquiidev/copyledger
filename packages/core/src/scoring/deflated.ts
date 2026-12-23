// Sharpe probabiliste et Sharpe déflaté (Bailey et López de Prado, 2012 et 2014).
// Le Sharpe observé d'une stratégie est gonflé quand on a essayé plusieurs variantes avant de garder la meilleure
// (biais de sélection) et quand les rendements ne sont pas normaux (asymétrie, queues épaisses).
// Ce module ne fait que les maths : il ne connaît ni traders ni découvertes.

/** Constante d'Euler-Mascheroni. */
const EULER_GAMMA = 0.5772156649015329;
/** Nombre minimal de périodes pour estimer asymétrie et aplatissement (le moment d'ordre 4 en demande au moins 4). */
const MIN_MOMENT_PERIODS = 4;

/** Complément de la fonction d'erreur (Numerical Recipes, erreur relative < 1,2e-7). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(
    -z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806
      + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
  );
  return x >= 0 ? r : 2 - r;
}

/** Fonction de répartition de la loi normale centrée réduite. */
export function normCdf(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}

/** Quantile de la loi normale centrée réduite (algorithme d'Acklam, erreur relative < 1,2e-9). */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - low) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
    / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export interface Moments {
  mean: number;
  /** Écart-type de l'échantillon (dénominateur n − 1). */
  std: number;
  /** Asymétrie (moment centré d'ordre 3 sur écart-type de population au cube) ; null si la série est constante. */
  skew: number | null;
  /** Aplatissement non excédentaire (3 pour une loi normale) ; null si la série est constante. */
  kurt: number | null;
}

export function sampleMoments(xs: number[]): Moments {
  const n = xs.length;
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  // Série constante testée par égalité : la moyenne de n valeurs identiques n'est pas toujours exacte en flottant,
  // et une variance résiduelle de 1e-35 donnerait un Sharpe astronomique.
  if (xs.every((x) => x === xs[0])) return { mean: xs[0] ?? mean, std: 0, skew: null, kurt: null };
  const m2 = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
  const std = n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : 0;
  const m3 = xs.reduce((s, x) => s + (x - mean) ** 3, 0) / n;
  const m4 = xs.reduce((s, x) => s + (x - mean) ** 4, 0) / n;
  return { mean, std, skew: m3 / m2 ** 1.5, kurt: m4 / m2 ** 2 };
}

interface ShapeInput { sr: number; skew: number; kurt: number }

/** Variance (relative) de l'estimation du Sharpe : 1 − γ3·SR + (γ4 − 1)/4·SR². */
function sharpeVarianceFactor({ sr, skew, kurt }: ShapeInput): number {
  return 1 - skew * sr + ((kurt - 1) / 4) * sr * sr;
}

/** Probabilité que le vrai Sharpe dépasse `srBench`, sachant le Sharpe observé sur `periods` périodes. */
export function probabilisticSharpe(input: ShapeInput & { periods: number }, srBench = 0): number {
  const factor = sharpeVarianceFactor(input);
  if (factor <= 0) return input.sr > srBench ? 1 : 0;
  return normCdf(((input.sr - srBench) * Math.sqrt(input.periods - 1)) / Math.sqrt(factor));
}

/**
 * Sharpe maximal attendu par pur hasard parmi `trials` essais indépendants dont les Sharpe ont pour écart-type `srStd`.
 * Un seul essai : aucune sélection, donc aucun biais.
 */
export function expectedMaxSharpe(trials: number, srStd: number): number {
  if (trials <= 1) return 0;
  return srStd * ((1 - EULER_GAMMA) * normInv(1 - 1 / trials) + EULER_GAMMA * normInv(1 - 1 / (trials * Math.E)));
}

/** Nombre de périodes à observer pour que le Sharpe `sr` dépasse `srBench` avec la confiance donnée ; null si sr ≤ srBench. */
export function minTrackRecord(input: ShapeInput, confidence: number, srBench = 0): number | null {
  if (input.sr <= srBench) return null;
  const z = normInv(confidence);
  return 1 + sharpeVarianceFactor(input) * (z / (input.sr - srBench)) ** 2;
}

export interface DeflatedSharpe {
  periods: number;
  /** Sharpe par période (non annualisé) : moyenne ÷ écart-type de la série. */
  sr: number;
  skew: number;
  kurt: number;
  /** Nombre de variantes essayées avant de garder celle-ci. */
  trials: number;
  /** Sharpe qu'on obtiendrait par hasard en gardant la meilleure des `trials` variantes. */
  sr0: number;
  /** Probabilité que le vrai Sharpe soit positif, sans tenir compte du nombre d'essais. */
  psr: number;
  /** Probabilité que le vrai Sharpe dépasse celui du hasard (`sr0`) : le Sharpe déflaté. */
  dsr: number;
  /**
   * Périodes nécessaires pour atteindre 95 % de confiance au Sharpe observé ; null s'il ne dépasse pas `sr0`.
   * `sr0` est figé à sa valeur actuelle alors qu'il baisse quand les périodes s'ajoutent : c'est une borne haute.
   */
  minPeriods: number | null;
}

/**
 * Sharpe déflaté d'une série de rendements par période.
 * Les Sharpe des essais sont inconnus (une seule série observée) : leur écart-type est approché par l'erreur
 * standard du Sharpe observé, hypothèse usuelle à défaut de la dispersion réelle entre essais.
 * Rend null si la série est trop courte ou constante.
 */
export function deflatedSharpe(xs: number[], trials: number): DeflatedSharpe | null {
  if (xs.length < MIN_MOMENT_PERIODS) return null;
  const m = sampleMoments(xs);
  if (m.std === 0 || m.skew === null || m.kurt === null) return null;
  const periods = xs.length;
  const sr = m.mean / m.std;
  const shape = { sr, skew: m.skew, kurt: m.kurt };
  const se = Math.sqrt(Math.max(sharpeVarianceFactor(shape), 0) / (periods - 1));
  const n = Math.max(1, Math.floor(trials));
  const sr0 = expectedMaxSharpe(n, se);
  return {
    periods,
    sr,
    skew: m.skew,
    kurt: m.kurt,
    trials: n,
    sr0,
    psr: probabilisticSharpe({ ...shape, periods }),
    dsr: probabilisticSharpe({ ...shape, periods }, sr0),
    minPeriods: minTrackRecord(shape, 0.95, sr0),
  };
}
