// packages/core/src/copy/effect.ts
import { adviceSaved, type AdviceRecord } from './advice';
import { watchSaved, type WatchRecord } from './watch';

const DAY = 86_400_000;

/** En dessous de ce nombre d'événements mesurés, la page prévient que l'échantillon est trop petit. */
export const EFFECT_MIN_EVENTS = 20;

export type EffectAgent = 'superviseur' | 'veille';

/** Un événement d'agent dont la valeur à 24 h est connue. */
export interface EffectEvent {
  agent: EffectAgent;
  time: number; // heure de la mesure : événement + 24 h
  saved: number; // > 0 : perte évitée, < 0 : gain manqué
}

export interface EffectSummary {
  events: EffectEvent[]; // triés par heure
  net: number; // somme des `saved`
  byAgent: Record<EffectAgent, { net: number; n: number }>;
  pending: number; // pas encore mesurés
  unmeasurable: number; // prix ou mesure indisponible : hors total
  measured: number; // = events.length
}

/**
 * Cumul de ce que les agents auraient évité (> 0) ou fait manquer (< 0), mesuré à 24 h, en mode observation seulement :
 * en observation les avis ne sont pas appliqués, l'équité réelle est donc celle « sans agents ».
 */
export function agentEffect(advice: AdviceRecord[], watch: WatchRecord[], feeRate: number): EffectSummary {
  const events: EffectEvent[] = [];
  let pending = 0;
  let unmeasurable = 0;

  for (const r of advice) {
    if (r.mode !== 'observation' || (r.decision !== 'réduire' && r.decision !== 'ignorer')) continue;
    if (r.px24h === null) { pending += 1; continue; }
    const saved = adviceSaved(r, r.px24h, feeRate);
    if (saved === null) { unmeasurable += 1; continue; }
    events.push({ agent: 'superviseur', time: r.time + DAY, saved });
  }

  for (const r of watch) {
    if (r.mode !== 'observation' || r.kind !== 'wallet' || r.verdict !== 'valider') continue;
    if (r.measure === null) { pending += 1; continue; }
    const saved = watchSaved(r);
    if (saved === null) { unmeasurable += 1; continue; }
    events.push({ agent: 'veille', time: r.time + DAY, saved });
  }

  events.sort((a, b) => a.time - b.time);
  const byAgent: EffectSummary['byAgent'] = { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } };
  let net = 0;
  for (const e of events) {
    net += e.saved;
    byAgent[e.agent].net += e.saved;
    byAgent[e.agent].n += 1;
  }
  return { events, net, byAgent, pending, unmeasurable, measured: events.length };
}

/** Série « équité + effet cumulé » aux mêmes instants que les points d'équité (points triés par heure croissante). */
export function withAgentEffect(
  points: { time: number; value: number }[],
  events: EffectEvent[],
): { time: number; value: number; withAgents: number }[] {
  const sorted = [...events].sort((a, b) => a.time - b.time);
  let i = 0;
  let cumul = 0;
  return points.map((p) => {
    while (i < sorted.length && sorted[i].time <= p.time) {
      cumul += sorted[i].saved;
      i += 1;
    }
    return { time: p.time, value: p.value, withAgents: p.value + cumul };
  });
}

/** Ce que la page doit montrer, décidé ici pour être testé (le dépôt n'a pas de tests de composants web). */
export interface EffectView {
  showLine: boolean; // la ligne « avec agents » n'est tracée que si au moins un événement est mesuré et que le net n'est pas nul
  netPct: number | null; // net / capital de départ ; null si le capital est nul
  warnings: string[]; // textes affichés tels quels
}

export function effectView(s: EffectSummary, startingCapital: number): EffectView {
  const warnings = [
    'Estimation : suppose que la part réduite ou écartée n\'aurait pas été rouverte plus tard par le rééquilibrage.',
    'Les effets du superviseur et de la veille peuvent se recouvrir.',
    'Seuls les avis et propositions en mode observation sont comptés.',
  ];
  if (s.measured < EFFECT_MIN_EVENTS) {
    warnings.push(`Moins de ${EFFECT_MIN_EVENTS} événements mesurés : échantillon trop petit pour conclure.`);
  }
  return {
    showLine: s.measured > 0 && s.net !== 0,
    netPct: startingCapital > 0 ? s.net / startingCapital : null,
    warnings,
  };
}
