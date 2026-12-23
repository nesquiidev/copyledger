import type { PerpHistory } from '../types';

/** Écart maximal entre les deux points qui encadrent l'échéance pour accepter l'interpolation. */
export const OUTCOME_MAX_GAP_MS = 36 * 3_600_000;

/** Note d'une mesure dont le gain est rapporté à la valeur à la photo faute de série complète ; le rapport de validation la compte. */
export const CAPITAL_FALLBACK_NOTE = 'capital : valeur du compte à la photo (valeur du compte absente ou trop espacée sur la fenêtre)';

const DAY_MS = 86_400_000;

/**
 * Base de mesure : heure de la photo et valeur du compte à ce moment. Le gain de base n'en fait pas partie :
 * le gain cumulé d'Hyperliquid repart de zéro au début de chaque fenêtre téléchargée, la base et l'échéance
 * doivent donc se lire sur la même série.
 */
export interface OutcomeBase {
  time: number;
  value: number;
}

export interface OutcomeResult {
  status: 'ok' | 'non mesurable';
  roi: number | null;
  pnl: number | null;
  note: string | null;
}

/**
 * Valeur interpolée à l'instant t, et écart entre les deux points qui l'encadrent ; null hors de la série.
 * La série doit être triée par heure croissante (c'est le cas de l'historique `portfolio`).
 */
export function interpolateAt(
  points: { time: number; value: number }[],
  t: number,
): { value: number; gapMs: number } | null {
  if (points.length === 0) return null;
  if (t < points[0].time || t > points[points.length - 1].time) return null;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.time === t) return { value: p.value, gapMs: 0 };
    if (p.time > t) {
      // i ≥ 1 ici : t ≥ points[0].time et points[0].time ≠ t.
      const a = points[i - 1];
      const gapMs = p.time - a.time;
      return { value: a.value + ((t - a.time) / gapMs) * (p.value - a.value), gapMs };
    }
  }
  return null;
}

const refuse = (note: string): OutcomeResult => ({ status: 'non mesurable', roi: null, pnl: null, note });

/**
 * Valeur moyenne (pondérée par le temps, interpolation linéaire) de la série sur [t0, t1] ; null si la série ne couvre
 * pas la fenêtre, si deux points consécutifs sont plus espacés que OUTCOME_MAX_GAP_MS, ou si la moyenne n'est pas positive.
 */
export function averageValue(points: { time: number; value: number }[], t0: number, t1: number): number | null {
  const start = interpolateAt(points, t0);
  const end = interpolateAt(points, t1);
  if (start === null || end === null || t1 <= t0) return null;
  // Points réellement observés qui encadrent la fenêtre : du dernier point ≤ t0 au premier point ≥ t1. Le trou est
  // contrôlé entre points consécutifs de cette suite, y compris quand un point tombe exactement sur t0 ou t1
  // (l'écart d'interpolation vaudrait alors 0 et cacherait le trou voisin).
  let first = 0;
  while (first + 1 < points.length && points[first + 1].time <= t0) first += 1;
  let last = points.length - 1;
  while (last > 0 && points[last - 1].time >= t1) last -= 1;
  for (let i = first; i < last; i++) {
    if (points[i + 1].time - points[i].time > OUTCOME_MAX_GAP_MS) return null;
  }
  const inner = points.filter((p) => p.time > t0 && p.time < t1);
  const path = [{ time: t0, value: start.value }, ...inner, { time: t1, value: end.value }];
  let area = 0;
  for (let i = 1; i < path.length; i++) {
    area += ((path[i - 1].value + path[i].value) / 2) * (path[i].time - path[i - 1].time);
  }
  const mean = area / (t1 - t0);
  return mean > 0 ? mean : null;
}

export interface MeasureOptions {
  /**
   * Capital auquel le gain est rapporté. `start` (défaut) : valeur du compte à la photo. `average` : valeur moyenne du
   * compte sur la fenêtre, pour ne pas fausser le ROI d'un trader qui dépose ou retire beaucoup pendant la période
   * (le gain cumulé exclut déjà les dépôts et retraits, pas le capital sur lequel il a été gagné).
   */
  capital?: 'start' | 'average';
}

/**
 * ROI du compte à `base.time + horizonDays` : gain cumulé interpolé à l'échéance, moins le gain cumulé interpolé
 * à la base, sur la même série téléchargée, divisé par le capital (voir `MeasureOptions`).
 * En mode `average`, si la valeur du compte manque ou est trop espacée, on retombe sur la valeur à la photo et la note le dit.
 */
export function measureOutcome(
  history: PerpHistory,
  base: OutcomeBase,
  horizonDays: number,
  opts: MeasureOptions = {},
): OutcomeResult {
  // Écrit en négation pour refuser aussi NaN.
  if (!(base.value > 0)) return refuse('valeur de base du compte nulle ou négative');
  const target = base.time + horizonDays * DAY_MS;
  const start = interpolateAt(history.pnl, base.time);
  const end = interpolateAt(history.pnl, target);
  if (start === null) return refuse('l\'historique ne couvre pas l\'heure de la photo');
  if (end === null) return refuse(`l'historique ne couvre pas l'échéance de ${horizonDays} jours`);
  const gap = Math.max(start.gapMs, end.gapMs);
  if (gap > OUTCOME_MAX_GAP_MS) {
    return refuse(`points trop espacés autour de la photo ou de l'échéance (${Math.round(gap / 3_600_000)} h)`);
  }
  const pnl = end.value - start.value;
  if (opts.capital !== 'average') return { status: 'ok', roi: pnl / base.value, pnl, note: null };
  const avg = averageValue(history.accountValue, base.time, target);
  if (avg === null) {
    return {
      status: 'ok',
      roi: pnl / base.value,
      pnl,
      note: CAPITAL_FALLBACK_NOTE,
    };
  }
  return { status: 'ok', roi: pnl / avg, pnl, note: null };
}
