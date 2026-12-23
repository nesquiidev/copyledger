import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from './index';
import { watchOverrides, watchProposals } from './schema';
import type {
  WatchKind, WatchMeasure, WatchMode, WatchOverride, WatchRecord, WatchRow, WatchSetting, WatchStatus, WatchVerdict,
} from '../copy/watch';

const DAY = 86_400_000;

const toRow = (r: typeof watchProposals.$inferSelect): WatchRow => ({
  ...r,
  kind: r.kind as WatchKind,
  verdict: r.verdict as WatchVerdict | null,
  mode: r.mode as WatchMode,
  status: r.status as WatchStatus,
  measure: r.measure as WatchMeasure | null,
});

export function insertWatchProposal(db: Db, r: WatchRecord): number {
  return db.insert(watchProposals).values(r).returning({ id: watchProposals.id }).get().id;
}

export function getWatchProposal(db: Db, id: number): WatchRow | null {
  const r = db.select().from(watchProposals).where(eq(watchProposals.id, id)).get();
  return r ? toRow(r) : null;
}

export function listWatchProposals(db: Db, limit: number): WatchRow[] {
  return db.select().from(watchProposals).orderBy(desc(watchProposals.time), desc(watchProposals.id)).limit(limit).all().map(toRow);
}

export function listWatchBetween(db: Db, from: number, to: number): WatchRow[] {
  return db.select().from(watchProposals)
    .where(and(gte(watchProposals.time, from), lt(watchProposals.time, to)))
    .orderBy(asc(watchProposals.time), asc(watchProposals.id)).all().map(toRow);
}

/** Propositions pour lesquelles Opus a été appelé depuis `since` (sert au quota quotidien). */
export function countOpusSince(db: Db, since: number): number {
  return db.select({ n: sql<number>`count(*)` }).from(watchProposals)
    .where(and(isNotNull(watchProposals.opusMs), gte(watchProposals.time, since))).get()!.n;
}

/** Changements appliqués depuis `since`, annulés compris (ils ont bien été appliqués). */
export function countWatchAppliedSince(db: Db, kind: WatchKind, since: number): number {
  return db.select({ n: sql<number>`count(*)` }).from(watchProposals)
    .where(and(eq(watchProposals.kind, kind), gte(watchProposals.appliedAt, since))).get()!.n;
}

/** Propositions sur une cible créées ou annulées depuis `since`. */
export function recentWatchTarget(db: Db, kind: WatchKind, target: string, since: number): WatchRow[] {
  return db.select().from(watchProposals).where(and(
    eq(watchProposals.kind, kind), eq(watchProposals.target, target),
    or(gte(watchProposals.time, since), gte(watchProposals.cancelledAt, since)),
  )).orderBy(desc(watchProposals.id)).all().map(toRow);
}

/** Dernier changement de ce réglage encore au statut « appliquée » avant la proposition `id`. */
export function latestAppliedBefore(db: Db, setting: WatchSetting, id: number): WatchRow | null {
  const r = db.select().from(watchProposals).where(and(
    eq(watchProposals.kind, 'reglage'), eq(watchProposals.target, setting),
    eq(watchProposals.status, 'appliquée'), lt(watchProposals.id, id),
  )).orderBy(desc(watchProposals.id)).limit(1).get();
  return r ? toRow(r) : null;
}

export function setWatchStatus(
  db: Db, id: number, patch: { status: WatchStatus; appliedAt?: number | null; cancelledAt?: number | null },
): void {
  db.update(watchProposals).set(patch).where(eq(watchProposals.id, id)).run();
}

/** Propositions avec positions dont la mesure à 24 h est échue et pas encore relevée. */
export function listWatchDue(db: Db, now: number): WatchRow[] {
  return db.select().from(watchProposals).where(and(
    isNotNull(watchProposals.positionsJson), isNull(watchProposals.measure), lte(watchProposals.time, now - DAY),
  )).orderBy(asc(watchProposals.time)).limit(200).all().map(toRow);
}

export function setWatchOutcome(db: Db, id: number, result: number | null, measure: WatchMeasure): void {
  db.update(watchProposals).set({ result24h: result, measure }).where(eq(watchProposals.id, id)).run();
}

export function listWatchOverrides(db: Db): WatchOverride[] {
  return db.select().from(watchOverrides).all().map((r) => ({ ...r, setting: r.setting as WatchSetting }));
}

export function upsertWatchOverride(db: Db, o: WatchOverride): void {
  db.insert(watchOverrides).values(o).onConflictDoUpdate({
    target: watchOverrides.setting,
    set: { value: o.value, proposalId: o.proposalId, effectiveAt: o.effectiveAt, expiresAt: o.expiresAt },
  }).run();
}

export function deleteWatchOverride(db: Db, setting: WatchSetting): void {
  db.delete(watchOverrides).where(eq(watchOverrides.setting, setting)).run();
}
