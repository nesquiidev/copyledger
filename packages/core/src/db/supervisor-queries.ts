import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from './index';
import { copySupervisor } from './schema';
import type { AdviceDecision, AdviceMode, AdviceRecord, AdviceRow } from '../copy/advice';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const toRow = (r: typeof copySupervisor.$inferSelect): AdviceRow => ({
  ...r, decision: r.decision as AdviceDecision | null, mode: r.mode as AdviceMode,
});

export function insertAdvice(db: Db, r: AdviceRecord): number {
  return db.insert(copySupervisor).values(r).returning({ id: copySupervisor.id }).get().id;
}

/** Appels faits depuis `since`, échecs compris (sert aux quotas). */
export function countAdviceSince(db: Db, since: number): number {
  return db.select({ n: sql<number>`count(*)` }).from(copySupervisor).where(gte(copySupervisor.time, since)).get()!.n;
}

/**
 * Requête des avis rendus dont le prix à 1 h ou à 24 h est échu et pas encore relevé.
 * Le terme redondant `px_1h IS NULL OR px_24h IS NULL` sert à SQLite pour reconnaître l'index partiel copy_supervisor_due.
 */
export function dueAdviceQuery(db: Db, now: number) {
  return db.select().from(copySupervisor).where(and(
    isNotNull(copySupervisor.decision),
    or(isNull(copySupervisor.px1h), isNull(copySupervisor.px24h)),
    or(
      and(isNull(copySupervisor.px1h), lte(copySupervisor.time, now - HOUR)),
      and(isNull(copySupervisor.px24h), lte(copySupervisor.time, now - DAY)),
    ),
  )).orderBy(asc(copySupervisor.time)).limit(500);
}

/** Avis rendus dont le prix à 1 h ou à 24 h est échu et pas encore relevé. */
export function listAdviceDue(db: Db, now: number): AdviceRow[] {
  return dueAdviceQuery(db, now).all().map(toRow);
}

export function setAdvicePrice(db: Db, id: number, horizon: '1h' | '24h', px: number): void {
  db.update(copySupervisor).set(horizon === '1h' ? { px1h: px } : { px24h: px }).where(eq(copySupervisor.id, id)).run();
}

export function listAdvice(db: Db, limit: number, mode?: AdviceMode): AdviceRow[] {
  return db.select().from(copySupervisor).where(mode ? eq(copySupervisor.mode, mode) : undefined).orderBy(desc(copySupervisor.time), desc(copySupervisor.id))
    .limit(limit).all().map(toRow);
}

export function listAdviceBetween(db: Db, from: number, to: number): AdviceRow[] {
  return db.select().from(copySupervisor)
    .where(and(gte(copySupervisor.time, from), lt(copySupervisor.time, to)))
    .orderBy(asc(copySupervisor.time), asc(copySupervisor.id)).all().map(toRow);
}
