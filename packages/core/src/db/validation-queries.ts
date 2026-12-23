import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './index';
import { candidateOutcomes, discoveryCandidates } from './schema';
import { CAPITAL_FALLBACK_NOTE } from '../scoring/outcome';
import type { ValidationRow } from '../scoring/validation';

const DAY = 86_400_000;

export interface CandidateBase { time: number; pnl: number; value: number }

/** Un candidat de la découverte, tel qu'on l'enregistre (retenu ou rejeté). */
export interface CandidateRecord {
  runTime: number;
  address: string;
  rawRank: number; // rang dans le pool préfiltré, 1 = plus gros gain à 30 jours (le classement brut)
  status: 'retenu' | 'rejeté';
  reasons: string[]; // motifs de rejet, vide si retenu
  score: number | null;
  scoreRank: number | null; // rang par score parmi les retenus
  tracked: boolean;
  base: CandidateBase | null; // dernier point de l'historique : base de la mesure du ROI
  metricsJson: string;
}

export interface DueCandidate { id: number; address: string; horizonDays: number; base: CandidateBase }

export interface OutcomeRecord {
  candidateId: number;
  horizonDays: number;
  measuredAt: number;
  roi: number | null;
  pnl: number | null;
  status: 'ok' | 'non mesurable';
  note: string | null;
}

/** Enregistre la photo d'une découverte en une transaction ; un candidat déjà enregistré pour cette découverte est ignoré. */
export function insertCandidates(db: Db, rows: CandidateRecord[]): void {
  if (rows.length === 0) return;
  db.transaction((tx) => {
    for (const r of rows) {
      tx.insert(discoveryCandidates).values({
        runTime: r.runTime, address: r.address, rawRank: r.rawRank, status: r.status,
        reasonsJson: JSON.stringify(r.reasons), score: r.score, scoreRank: r.scoreRank, tracked: r.tracked ? 1 : 0,
        baseTime: r.base?.time ?? null, basePnl: r.base?.pnl ?? null, baseValue: r.base?.value ?? null,
        metricsJson: r.metricsJson,
      }).onConflictDoNothing().run();
    }
  });
}

/** Candidats dont l'échéance (base + horizon + marge) est passée et qui n'ont pas encore de mesure pour cet horizon. */
export function listDueCandidates(db: Db, now: number, horizons: number[], marginMs: number): DueCandidate[] {
  const out: DueCandidate[] = [];
  for (const h of horizons) {
    const rows = db.all<{ id: number; address: string; baseTime: number; basePnl: number; baseValue: number }>(sql`
      SELECT c.id AS id, c.address AS address, c.base_time AS baseTime, c.base_pnl AS basePnl, c.base_value AS baseValue
      FROM discovery_candidates c
      WHERE c.base_time IS NOT NULL AND c.base_pnl IS NOT NULL AND c.base_value IS NOT NULL
        AND c.base_time + ${h * DAY + marginMs} <= ${now}
        AND NOT EXISTS (SELECT 1 FROM candidate_outcomes o WHERE o.candidate_id = c.id AND o.horizon_days = ${h})
      ORDER BY c.base_time, c.id`);
    for (const r of rows) {
      out.push({ id: r.id, address: r.address, horizonDays: h, base: { time: r.baseTime, pnl: r.basePnl, value: r.baseValue } });
    }
  }
  return out;
}

/** Une mesure par candidat et par horizon, jamais refaite : un doublon est ignoré. */
export function insertOutcome(db: Db, o: OutcomeRecord): void {
  db.insert(candidateOutcomes).values(o).onConflictDoNothing().run();
}

/** Lignes du rapport : un candidat par ligne, avec son ROI à l'horizon demandé (null sans mesure ou non mesurable). */
export function listValidationRows(db: Db, horizonDays: number): ValidationRow[] {
  const c = discoveryCandidates;
  const o = candidateOutcomes;
  return db.select({
    runTime: c.runTime, address: c.address, status: c.status, rawRank: c.rawRank, scoreRank: c.scoreRank, score: c.score, roi: o.roi, note: o.note,
  }).from(c)
    .leftJoin(o, and(eq(o.candidateId, c.id), eq(o.horizonDays, horizonDays), eq(o.status, 'ok')))
    .orderBy(asc(c.runTime), asc(c.rawRank)).all()
    .map(({ note, ...r }) => ({ ...r, status: r.status as ValidationRow['status'], atSnapshotValue: note === CAPITAL_FALLBACK_NOTE }));
}

export function validationMeta(db: Db): { runs: number; firstRun: number | null; lastRun: number | null; traders: number } {
  const r = db.select({
    runs: sql<number>`count(distinct ${discoveryCandidates.runTime})`,
    firstRun: sql<number | null>`min(${discoveryCandidates.runTime})`,
    lastRun: sql<number | null>`max(${discoveryCandidates.runTime})`,
    traders: sql<number>`count(distinct ${discoveryCandidates.address})`,
  }).from(discoveryCandidates).get();
  return { runs: r?.runs ?? 0, firstRun: r?.firstRun ?? null, lastRun: r?.lastRun ?? null, traders: r?.traders ?? 0 };
}

/** Relit les candidats enregistrés (le plus ancien d'abord, puis par rang brut). */
export function listCandidates(db: Db): (CandidateRecord & { id: number })[] {
  return db.select().from(discoveryCandidates).orderBy(asc(discoveryCandidates.runTime), asc(discoveryCandidates.rawRank)).all()
    .map((r) => ({
      id: r.id, runTime: r.runTime, address: r.address, rawRank: r.rawRank, status: r.status as CandidateRecord['status'],
      reasons: JSON.parse(r.reasonsJson) as string[], score: r.score, scoreRank: r.scoreRank, tracked: r.tracked === 1,
      base: r.baseTime !== null && r.basePnl !== null && r.baseValue !== null ? { time: r.baseTime, pnl: r.basePnl, value: r.baseValue } : null,
      metricsJson: r.metricsJson,
    }));
}

export interface LatestCandidate extends CandidateRecord { id: number; roi7: number | null; roi14: number | null }

/** Candidats de la dernière découverte, avec leur ROI mesuré à 7 et 14 jours (null sans mesure ou non mesurable). */
export function listLatestCandidates(db: Db): LatestCandidate[] {
  const last = db.select({ t: sql<number | null>`max(${discoveryCandidates.runTime})` }).from(discoveryCandidates).get()?.t ?? null;
  if (last === null) return [];
  const rows = listCandidates(db).filter((c) => c.runTime === last);
  if (rows.length === 0) return [];
  const outcomes = db.select().from(candidateOutcomes)
    .where(and(inArray(candidateOutcomes.candidateId, rows.map((r) => r.id)), eq(candidateOutcomes.status, 'ok'))).all();
  const roi = (id: number, h: number) => outcomes.find((o) => o.candidateId === id && o.horizonDays === h)?.roi ?? null;
  return rows.map((r) => ({ ...r, roi7: roi(r.id, 7), roi14: roi(r.id, 14) }));
}
