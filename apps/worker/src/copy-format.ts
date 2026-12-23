// Mise en forme des alertes et bilans de la copie (sans état).
import { type AdviceDecision, parisDay } from '@copyledger/core/copy';
import { dec1, formatMoney, formatSignedMoney } from '@copyledger/core/format';
import type { Alert } from './alerts';

const HOUR = 3_600_000;

/** Taille lisible en français : « 0,0005 ». */
const SIZE = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 8, useGrouping: false });
export const formatSz = (x: number) => SIZE.format(x);

/** Compte supplémentaire : identifiant (adresse `?compte=`) et étiquette affichée dans les alertes. */
export interface CopyAccountLabel {
  id: string;
  label: string;
}

export interface CopyReport {
  day: string;
  startEquity: number;
  endEquity: number;
  startingCapital: number;
  orderCount: number;
  fees: number;
  funding: number;
  exposure: number;
  advice?: { count: number; byDecision: Record<AdviceDecision, number>; net24h: number | null };
  watch?: { count: number; valider: number; refuser: number; net24h: number | null };
}

export const copyLink = (dashboardUrl: string, account?: CopyAccountLabel) =>
  `${dashboardUrl}/copie${account ? `?compte=${account.id}` : ''}`;

/** Heure de Paris lisible : « 14:05 ». */
export const clock = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });

/** Durée d'un arrêt, lisible : « 42 min », « 6 h », « 5 h 30 ». */
export const formatGap = (ms: number) => {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, '0')}`;
};

export const signedPct1 = (x: number) => `${x >= 0 ? '+' : ''}${dec1(x * 100)} %`;

export function formatCopyReport(r: CopyReport, dashboardUrl: string, account?: CopyAccountLabel): Alert {
  const [, month, dayOfMonth] = r.day.split('-');
  const pct = (num: number, den: number) => (den > 0 && num >= 0 ? signedPct1(num / den - 1) : '—');
  const leverage = r.endEquity > 0 ? `${dec1(r.exposure / r.endEquity)}×` : '—';
  return {
    title: `📒 Copie top 10${account ? ` · ${account.label}` : ''} — bilan du ${dayOfMonth}/${month}`,
    body: [
      `Équité ${formatMoney(r.endEquity)} (${pct(r.endEquity, r.startEquity)} sur la journée, `
        + `${pct(r.endEquity, r.startingCapital)} depuis le début)`,
      `${r.orderCount} ordres · frais ${formatMoney(-r.fees)} · funding ${formatSignedMoney(r.funding)}`,
      `Exposition ${leverage}`,
      ...(r.advice ? [`Agent : ${r.advice.count} avis (${r.advice.byDecision.copier} copier · ${r.advice.byDecision['réduire']} réduire · `
        + `${r.advice.byDecision.ignorer} ignorer) · bilan cumulé des vetos à 24 h ${r.advice.net24h === null ? '—' : formatSignedMoney(r.advice.net24h)}`] : []),
      ...(r.watch ? [`Veille : ${r.watch.count} proposition${r.watch.count > 1 ? 's' : ''} (${r.watch.valider} validée${r.watch.valider > 1 ? 's' : ''} · `
        + `${r.watch.refuser} refusée${r.watch.refuser > 1 ? 's' : ''}) · `
        + `bilan à 24 h ${r.watch.net24h === null ? '—' : formatSignedMoney(r.watch.net24h)}`] : []),
      `→ ${copyLink(dashboardUrl, account)}`,
    ].join('\n'),
    priority: 'default',
  };
}

/** Bornes [début, fin) en ms d'un jour de Paris AAAA-MM-JJ (gère l'heure d'été). */
export function parisDayBounds(day: string): [number, number] {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const midnightUtc = Date.UTC(y, m - 1, d);
  const start = [midnightUtc - 2 * HOUR, midnightUtc - HOUR, midnightUtc]
    .find((t) => parisDay(t) === day && parisDay(t - 1) !== day)!;
  const end = [start + 23 * HOUR, start + 24 * HOUR, start + 25 * HOUR]
    .find((t) => parisDay(t) !== day && parisDay(t - 1) === day)!;
  return [start, end];
}
