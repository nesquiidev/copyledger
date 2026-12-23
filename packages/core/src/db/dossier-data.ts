import { asc, eq, sql } from 'drizzle-orm';
import {
  accountPerformance, dailyResults, equityGaps, RECENT_GAPS_MS, samePeriod, type DossierAccount, type DossierInput,
} from '../copy/dossier';
import { agentEffect } from '../copy/effect';
import { placeboCheck, placeboConclusive, type PlaceboResult } from '../copy/placebo';
import type { LiveSnapshot } from '../copy/types';
import { validationReport, type ValidationReport } from '../scoring/validation';
import { getCopyEquity, getCopyMeta } from './copy-queries';
import type { Db } from './index';
import { copyFunding, copyJournal, copyOrders } from './schema';
import { listAdviceBetween } from './supervisor-queries';
import { listValidationRows } from './validation-queries';
import { listWatchBetween } from './watch-queries';

/** Un compte à lire. Le témoin est celui dont l'id vaut CONTROL_ID, et aucun autre. */
export interface DossierSource { id: string; label: string; startingCapital: number; feeRate: number; open: () => Db }
export const CONTROL_ID = 'main';

export interface DossierData extends Pick<DossierInput, 'agents' | 'agentsAccount' | 'comparisons'> {
  accounts: (DossierAccount & { id: string })[];
  placebo: { id: string; label: string; result: PlaceboResult }[];
  placeboConclusive: boolean;
}

function readAccount(db: Db, s: DossierSource, now: number): { account: DossierAccount & { id: string }; equity: { time: number; equity: number }[] } {
  const equity = getCopyEquity(db, 0, Infinity).map((p) => ({ time: p.time, equity: p.value }));
  const orders = db.select({ sz: copyOrders.sz, avgPx: copyOrders.avgPx, fee: copyOrders.fee, slippage: copyOrders.slippage })
    .from(copyOrders).orderBy(asc(copyOrders.id)).all();
  const funding = db.select({ v: sql<number>`coalesce(sum(${copyFunding.amount}), 0)` }).from(copyFunding).get()!.v;
  const stops = db.select({ n: sql<number>`count(*)` }).from(copyJournal).where(eq(copyJournal.kind, 'stop')).get()!.n;
  const raw = getCopyMeta(db, 'live');
  const live = raw === null ? null : (JSON.parse(raw) as Partial<LiveSnapshot>);
  return {
    equity,
    account: {
      id: s.id, label: s.label, startingCapital: s.startingCapital,
      performance: accountPerformance({ startingCapital: s.startingCapital, equity, orders, funding }),
      gaps: equityGaps(equity, { until: now }), recentGaps: equityGaps(equity, { since: now - RECENT_GAPS_MS, until: now }),
      daily: dailyResults(equity), stops,
      exposure: live?.equity && live.exposure !== undefined ? live.exposure / live.equity : null,
    },
  };
}

/**
 * Chiffres du dossier de décision, lus dans les bases des comptes sans rien y écrire. Sert au rapport (`pnpm dossier:run`)
 * et à la page « Décision » : les deux montrent donc les mêmes. Un compte illisible est signalé à `onError` et laissé de côté.
 */
export function collectDossier(sources: DossierSource[], now: number, onError: (id: string, err: Error) => void): DossierData {
  const data: DossierData = {
    accounts: [], agents: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } }, placebo: [], placeboConclusive: false,
  };
  const series = new Map<string, { time: number; equity: number }[]>();
  for (const s of sources) {
    try {
      const db = s.open();
      const { account, equity } = readAccount(db, s, now);
      const advice = listAdviceBetween(db, 0, now + 1);
      const watch = listWatchBetween(db, 0, now + 1);
      data.placebo.push({ id: s.id, label: s.label, result: placeboCheck(advice, watch, s.feeRate) });
      if (s.id === CONTROL_ID) {
        data.agents = agentEffect(advice, watch, s.feeRate).byAgent;
        data.agentsAccount = s.label;
      }
      data.accounts.push(account);
      series.set(s.id, equity);
    } catch (err) {
      onError(s.id, err as Error);
    }
  }
  data.placeboConclusive = data.placebo.some((p) => placeboConclusive(p.result.verdict));
  // Témoin illisible : rien n'est comparé, plutôt que de prendre un autre compte à sa place.
  const control = data.accounts.find((a) => a.id === CONTROL_ID);
  const controlEquity = series.get(CONTROL_ID);
  if (control && controlEquity) {
    data.comparisons = {
      controlLabel: control.label,
      demos: data.accounts.filter((a) => a.id !== CONTROL_ID)
        .map((a) => ({ label: a.label, result: samePeriod(controlEquity, series.get(a.id)!) })),
    };
  }
  return data;
}

/** Validation du score à chaque horizon, et si l'un d'eux permet de conclure. */
export function collectValidation(db: Db, horizons: readonly number[], opts: { topN: number; trials: number }): { reports: ValidationReport[]; conclusive: boolean } {
  const reports = horizons.map((h) => validationReport(listValidationRows(db, h), { ...opts, horizonDays: h }));
  return { reports, conclusive: reports.some((r) => r.verdict !== 'trop peu de données') };
}
