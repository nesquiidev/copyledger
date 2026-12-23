import { parisDay } from './copy/account';
import type { Contribution, CopyDay, LivePosition, LiveSnapshot } from './copy/types';
import type { EventType } from './types';

export interface DemoSummary {
  equity: number;
  sinceStart: number;
  sinceStartPct: number | null;
  dayPnl: number | null;
  exposureX: number | null;
}

/** Chiffres d'une démo pour la carte de l'accueil : équité, écart au capital, gain du jour (heure de Paris), exposition en ×. */
export function demoSummary(live: LiveSnapshot, today: CopyDay | null, startingCapital: number, now: number): DemoSummary {
  const day = today && today.day === parisDay(now) ? today : null;
  return {
    equity: live.equity,
    sinceStart: live.equity - startingCapital,
    sinceStartPct: startingCapital > 0 ? (live.equity - startingCapital) / startingCapital : null,
    dayPnl: day ? live.equity - day.startEquity : null,
    exposureX: live.equity > 0 ? live.exposure / live.equity : null,
  };
}

export interface TraderCopyShare {
  rank: number;
  exposure: number; // exposition en $ que ce trader apporte à la cible
  sidelined: string | null; // raison de la mise de côté, jusqu'au lendemain
  coins: { coin: string; share: number; value: number }[]; // poids du trader dans la cible de chaque crypto, plus gros d'abord
}

/** Contribution d'un trader à une démo, d'après la photo du compte ; null s'il n'est pas dans la copie (ou sans photo). */
export function traderCopyShare(live: LiveSnapshot | null, address: string): TraderCopyShare | null {
  const t = live?.traders.find((x) => x.address === address);
  if (!live || !t) return null;
  const coins = live.positions.flatMap((p) => {
    const c = p.contributors.find((x) => x.address === address);
    return c ? [{ coin: p.coin, share: c.share, value: Math.abs(p.value) * c.share }] : [];
  }).sort((a, b) => b.value - a.value);
  return { rank: t.rank, exposure: t.exposure, sidelined: t.sidelined, coins };
}

/** Adresses copiées en ce moment (traders du top sans ceux mis de côté). */
export function copiedAddresses(live: LiveSnapshot | null): Set<string> {
  return new Set((live?.traders ?? []).filter((t) => t.sidelined === null).map((t) => t.address));
}

/** Part de l'exposition totale sous laquelle une position rejoint le groupe des petites positions. */
export const SMALL_POSITION_SHARE = 0.01;

export interface GroupedPositions {
  main: LivePosition[];
  small: LivePosition[];
  smallTotal: { value: number; funding: number; unrealizedPnl: number };
}

/** Positions triées par valeur, les petites mises à part avec leur total ; une petite position seule reste avec les autres. */
export function groupPositions(positions: LivePosition[]): GroupedPositions {
  const sorted = [...positions].sort((a, b) => b.value - a.value);
  const min = sorted.reduce((s, p) => s + p.value, 0) * SMALL_POSITION_SHARE;
  const small = sorted.filter((p) => p.value < min);
  const alone = small.length < 2;
  const sum = (pick: (p: LivePosition) => number) => (alone ? 0 : small.reduce((s, p) => s + pick(p), 0));
  return {
    main: alone ? sorted : sorted.filter((p) => p.value >= min),
    small: alone ? [] : small,
    smallTotal: { value: sum((p) => p.value), funding: sum((p) => p.funding), unrealizedPnl: sum((p) => p.unrealizedPnl) },
  };
}

/** Traders d'une position : les `n` premiers, les autres, et le nombre de ceux dont la part s'afficherait « 0 % ». */
export function splitContributors(list: Contribution[], n = 3): { top: Contribution[]; others: Contribution[]; negligible: number } {
  const visible = list.filter((c) => Math.round(c.share * 100) > 0).sort((a, b) => b.share - a.share);
  return { top: visible.slice(0, n), others: visible.slice(n), negligible: list.length - visible.length };
}

const EVENTS: Record<EventType, string> = {
  OPEN: 'ouverture', CLOSE: 'fermeture', INCREASE: 'renfort', DECREASE: 'allègement', FLIP: 'retournement',
  LIQUIDATION: 'liquidation', ENTER_TRACKING: 'entrée en suivi', EXIT_TRACKING: 'sortie du suivi',
};

/** Nom français d'un type d'événement. */
export const eventLabel = (type: EventType): string => EVENTS[type];

const REJECTIONS: Record<string, string> = {
  minAccountValue: 'compte trop petit',
  minTradeCount: 'trop peu de trades',
  minAvgHoldMinutes: 'positions trop courtes',
  maxDrawdownLimit: 'drawdown trop élevé',
  maxAvgLeverage: 'levier moyen trop élevé',
  maxDrawdownWhenPerfect: 'réussite parfaite suspecte (drawdown élevé)',
};

/** Motif de rejet de la découverte, en français ; un motif inconnu est rendu tel quel. */
export const rejectionLabel = (reason: string): string => REJECTIONS[reason] ?? reason;

/** Ancienneté lisible : « 5 s », « 2 min », « 3 h », « 3 j » ; « jamais » sans date. */
export function formatAgo(now: number, t: number | null): string {
  if (t === null) return 'jamais';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} j`;
}

/** ROI en pourcentage à une décimale, avec signe : « +3,2 % » ; « — » sans mesure. */
export function formatRoi(x: number | null): string {
  if (x === null) return '—';
  return `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1).replace('.', ',')} %`;
}
