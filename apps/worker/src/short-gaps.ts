// Trous courts : intervalles de 10 min à 1 h sans valorisation réussie (Mac qui s'endort sur batterie, réseau coupé, arrêt court).
// Un seul ne mérite pas d'alerte, mais leur cumul fige la copie et ses garde-fous aussi sûrement qu'un long arrêt.
// Les trous d'une heure ou plus ont leur propre alerte (« reparti après… ») et ne sont pas comptés ici.

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Même seuil que l'audit (« trou dans la courbe d'équité »). */
export const SHORT_GAP_MIN_MS = 10 * MIN;
/** À partir d'une heure, c'est l'alerte de reprise qui prévient. */
export const SHORT_GAP_MAX_MS = HOUR;
/** Cumul qui déclenche l'alerte, sur `SHORT_GAP_WINDOW_MS` glissantes. */
export const SHORT_GAP_TOTAL_MS = HOUR;
export const SHORT_GAP_WINDOW_MS = 24 * HOUR;

export interface ShortGapState {
  gaps: { at: number; ms: number }[]; // `at` : fin du trou
}

export interface ShortGapAlert {
  count: number;
  totalMs: number;
  longestMs: number;
}

export const emptyShortGaps = (): ShortGapState => ({ gaps: [] });

/**
 * Note un intervalle entre deux valorisations réussies. Renvoie l'alerte à envoyer quand les trous courts des dernières 24 h
 * cumulent au moins une heure ; le cumul repart alors de zéro (les mêmes trous ne déclenchent pas une seconde alerte).
 */
export function noteGap(state: ShortGapState, now: number, gapMs: number): { state: ShortGapState; alert: ShortGapAlert | null } {
  const gaps = state.gaps.filter((g) => g.at > now - SHORT_GAP_WINDOW_MS);
  if (gapMs >= SHORT_GAP_MIN_MS && gapMs < SHORT_GAP_MAX_MS) gaps.push({ at: now, ms: gapMs });
  const totalMs = gaps.reduce((s, g) => s + g.ms, 0);
  if (totalMs < SHORT_GAP_TOTAL_MS) return { state: { gaps }, alert: null };
  return {
    state: { gaps: [] },
    alert: { count: gaps.length, totalMs, longestMs: Math.max(...gaps.map((g) => g.ms)) },
  };
}
