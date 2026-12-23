import type { Config } from '@copyledger/core/config';
import { applySelection, getPinnedAddresses, getTrackedWallets, insertCandidates, insertSnapshots, type CandidateBase, type Db } from '@copyledger/core/db';
import type { InfoClient } from '@copyledger/core/hyperliquid';
import { computeMetrics, estimateHoldMinutes, prefilter, rejectReasons, reconstructTrades, scoreCandidates, selectTracked } from '@copyledger/core/scoring';
import type { Candidate, Metrics, Selection } from '@copyledger/core/types';

export interface Analysed { address: string; metrics: Metrics; reasons: string[] }

/** Candidat analysé, avec ce qu'il faut pour la photo de la découverte (validation du score). */
interface Observed extends Analysed { rawRank: number; base: CandidateBase | null }

type Point = { time: number; value: number };
const last = (pts: Point[]): Point | null => pts[pts.length - 1] ?? null;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Le contrôle est horaire : sans marge, quelques secondes manquantes repousseraient la relance d'une heure. */
const RETRY_MARGIN_MS = 5 * 60_000;

/**
 * Découverte à lancer ? Une fois par jour ; après un échec (souvent un réseau coupé), nouvel essai au bout d'1 h, puis 2 h, 4 h…
 * et 24 h au plus : une découverte occupe l'API plus de 30 min.
 */
export function discoveryDue(o: { now: number; lastSuccess: number | null; lastAttempt: number | null; failures: number }): boolean {
  if (o.lastSuccess !== null && o.now - o.lastSuccess < DAY) return false;
  if (o.failures === 0 || o.lastAttempt === null) return true;
  return o.now - o.lastAttempt >= Math.min(DAY, HOUR * 2 ** (o.failures - 1)) - RETRY_MARGIN_MS;
}

export async function runDiscovery(deps: {
  client: Pick<InfoClient, 'leaderboard' | 'recentFills' | 'portfolio'>;
  db: Db;
  cfg: Config;
  now?: () => number;
  log?: (m: string) => void;
  /** Reçoit tous les candidats analysés (retenus ou non), pour calibrer les filtres. */
  onAnalysed?: (a: Analysed[]) => void;
}): Promise<{ selection: Selection[]; entered: string[]; exited: string[] }> {
  const { client, db, cfg } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;

  const entries = prefilter(await client.leaderboard(), {
    minAccountValue: cfg.filters.minAccountValue,
    candidatePoolSize: cfg.candidatePoolSize,
  });
  log(`découverte : ${entries.length} candidats après préfiltre`);

  const since = now() - cfg.analysis.windowDays * DAY;
  const candidates: Candidate[] = [];
  const analysed: Analysed[] = [];
  const observed: Observed[] = [];
  let failed = 0;
  for (const [i, entry] of entries.entries()) {
    try {
      // Comportement récent : les 2000 derniers fills, limités à la fenêtre d'analyse.
      const fills = (await client.recentFills(entry.address)).filter((f) => f.time >= since);
      const history = await client.portfolio(entry.address, 'low', 'perpMonth');
      const metrics = computeMetrics({ trades: reconstructTrades(fills), entry, history, holdMinutes: estimateHoldMinutes(fills) });
      const reasons = rejectReasons(metrics, cfg.filters);
      analysed.push({ address: entry.address, metrics, reasons });
      // Base de la mesure du ROI futur : dernier point de l'historique déjà téléchargé.
      const pnl = last(history.pnl);
      const value = last(history.accountValue);
      observed.push({
        address: entry.address, metrics, reasons, rawRank: i + 1,
        base: pnl && value ? { time: pnl.time, pnl: pnl.value, value: value.value } : null,
      });
      if (reasons.length === 0) candidates.push({ address: entry.address, metrics });
    } catch (err) {
      log(`découverte : ${entry.address} ignoré (${(err as Error).message})`);
      // Trop d'erreurs : l'API est probablement en cause, on garde la liste actuelle.
      if (++failed > entries.length / 2) {
        throw new Error(`découverte annulée : ${failed}/${entries.length} candidats en erreur`);
      }
    }
    if ((i + 1) % 10 === 0) log(`découverte : ${i + 1}/${entries.length} analysés, ${candidates.length} retenus`);
  }
  const counts = new Map<string, number>();
  for (const a of analysed) for (const r of a.reasons) counts.set(r, (counts.get(r) ?? 0) + 1);
  log(`découverte : rejets par filtre — ${[...counts].map(([k, n]) => `${k} ${n}`).join(', ') || 'aucun'}`);
  deps.onAnalysed?.(analysed);

  const scored = scoreCandidates(candidates, cfg.weights);
  // Photo de la découverte : tous les candidats, retenus ou rejetés. Un échec ne doit jamais annuler la découverte.
  const recordPhoto = (tracked: ReadonlySet<string>, t: number): void => {
    try {
      const byAddress = new Map(scored.map((s) => [s.address, s]));
      insertCandidates(db, observed.map((o) => {
        const s = byAddress.get(o.address);
        return {
          runTime: t, address: o.address, rawRank: o.rawRank, status: o.reasons.length === 0 ? 'retenu' : 'rejeté',
          reasons: o.reasons, score: s?.score ?? null, scoreRank: s?.rank ?? null, tracked: tracked.has(o.address),
          base: o.base, metricsJson: JSON.stringify(o.metrics),
        };
      }));
    } catch (err) {
      log(`photo des candidats non enregistrée : ${(err as Error).message}`);
    }
  };
  if (candidates.length === 0) {
    recordPhoto(new Set(), now());
    throw new Error('découverte : aucun candidat ne passe les filtres');
  }

  const before = new Set(getTrackedWallets(db).map((w) => w.address));
  const selection = selectTracked(scored, getPinnedAddresses(db), cfg);
  const t = now();
  insertSnapshots(db, scored, t);
  applySelection(db, selection, t);
  recordPhoto(new Set(selection.map((s) => s.address)), t);

  const after = new Set(selection.map((s) => s.address));
  log(`découverte terminée : ${scored.length} notés, ${selection.length} suivis`);
  return {
    selection,
    entered: [...after].filter((a) => !before.has(a)),
    exited: [...before].filter((a) => !after.has(a)),
  };
}
