import { insertOutcome, listDueCandidates, type DueCandidate, type Db } from '@copyledger/core/db';
import type { InfoClient } from '@copyledger/core/hyperliquid';
import { measureOutcome } from '@copyledger/core/scoring';

const DAY = 86_400_000;

/** Horizons (en jours) auxquels on mesure le ROI du compte d'un candidat. */
export const OUTCOME_HORIZONS = [7, 14];
/** On attend un peu après l'échéance pour que l'historique téléchargé la couvre. */
export const OUTCOME_MARGIN_MS = 2 * 3_600_000;
/** Si l'historique ne couvre toujours pas l'échéance (ou si l'API reste en erreur) après ce délai, la mesure est enregistrée « non mesurable ». */
export const OUTCOME_RETRY_MS = 3 * DAY;

/**
 * Mesure le ROI des candidats dont l'échéance est passée : un seul appel `portfolio` par adresse, quel que soit
 * le nombre de photos et d'horizons dus. Une adresse en erreur reste due et sera retentée au passage suivant.
 */
export async function measureOutcomes(deps: {
  client: Pick<InfoClient, 'portfolio'>;
  db: Db;
  now?: () => number;
  log?: (m: string) => void;
}): Promise<{ measured: number; failed: number }> {
  const { client, db } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;

  const due = listDueCandidates(db, now(), OUTCOME_HORIZONS, OUTCOME_MARGIN_MS);
  if (due.length === 0) return { measured: 0, failed: 0 };
  const byAddress = new Map<string, DueCandidate[]>();
  for (const d of due) {
    const list = byAddress.get(d.address) ?? [];
    list.push(d);
    byAddress.set(d.address, list);
  }

  let measured = 0;
  let failed = 0;
  for (const [address, items] of byAddress) {
    try {
      const history = await client.portfolio(address, 'low', 'perpMonth');
      const t = now();
      const lastPoint = history.pnl[history.pnl.length - 1]?.time ?? -Infinity;
      for (const d of items) {
        const target = d.base.time + d.horizonDays * DAY;
        // L'historique s'arrête avant l'échéance : on retentera plus tard, sauf si l'attente dure trop.
        if (lastPoint < target && t < target + OUTCOME_RETRY_MS) continue;
        // Gain rapporté au capital moyen de la fenêtre : un trader qui retire ou dépose beaucoup n'a pas travaillé sur sa valeur de départ.
        const r = measureOutcome(history, d.base, d.horizonDays, { capital: 'average' });
        insertOutcome(db, { candidateId: d.id, horizonDays: d.horizonDays, measuredAt: t, roi: r.roi, pnl: r.pnl, status: r.status, note: r.note });
        measured += 1;
      }
    } catch (err) {
      failed += 1;
      log(`mesure : ${address} ignoré (${(err as Error).message})`);
      // Une adresse qui reste en erreur bien après l'échéance est abandonnée (sinon elle serait retentée sans fin).
      const t = now();
      for (const d of items) {
        if (t < d.base.time + d.horizonDays * DAY + OUTCOME_RETRY_MS) continue;
        insertOutcome(db, { candidateId: d.id, horizonDays: d.horizonDays, measuredAt: t, roi: null, pnl: null, status: 'non mesurable', note: `API en erreur : ${(err as Error).message}` });
        measured += 1;
      }
      // Trop d'erreurs : l'API est probablement en cause, on arrête et on retentera au prochain passage.
      if (failed > byAddress.size / 2) {
        log(`mesure interrompue : ${failed}/${byAddress.size} adresses en erreur`);
        break;
      }
    }
  }
  log(`mesure : ${measured} résultat(s) enregistré(s), ${failed} adresse(s) en erreur`);
  return { measured, failed };
}
