import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from './index';
import { copyEquity, copyFunding, copyJournal, copyMeta, copyOrders, copyPositions } from './schema';
import type {
  Contribution, CopyDay, CopyOrder, CopyState, JournalEntry, JournalKind, LiveSnapshot, OrderReason,
} from '../copy/types';

export type CopyOrderRow = CopyOrder & { id: number };
export interface CopyFundingRow { time: number; coin: string; rate: number; amount: number }
export interface CopyEquityRow { time: number; equity: number; balance: number; margin: number; exposure: number }
export interface CopyCosts { fees: number; slippage: number; funding: number; funding24h: number; avgLagMs: number | null }
export interface CopyOverview {
  live: LiveSnapshot | null;
  today: CopyDay | null;
  orders: CopyOrderRow[];
  journal: JournalEntry[];
  costs: CopyCosts;
}

const json = <T>(v: string | null): T | null => (v === null ? null : (JSON.parse(v) as T));

export function getCopyMeta(db: Db, key: string): string | null {
  return db.select({ v: copyMeta.value }).from(copyMeta).where(eq(copyMeta.key, key)).get()?.v ?? null;
}

export function setCopyMeta(db: Db, key: string, value: string): void {
  db.insert(copyMeta).values({ key, value }).onConflictDoUpdate({ target: copyMeta.key, set: { value } }).run();
}

/** Remplace l'état du compte (positions, solde, journées). */
export function saveCopyState(db: Db, state: CopyState): void {
  db.transaction((tx) => {
    tx.delete(copyPositions).run();
    if (state.positions.length) tx.insert(copyPositions).values(state.positions).run();
    const meta: [string, string][] = [
      ['balance', JSON.stringify(state.balance)],
      ['today', JSON.stringify(state.today)],
      ['previousDay', JSON.stringify(state.previousDay)],
    ];
    for (const [key, value] of meta) {
      tx.insert(copyMeta).values({ key, value }).onConflictDoUpdate({ target: copyMeta.key, set: { value } }).run();
    }
  });
}

export function loadCopyState(db: Db): CopyState | null {
  const balance = json<number>(getCopyMeta(db, 'balance'));
  if (balance === null) return null;
  return {
    balance,
    positions: db.select().from(copyPositions).orderBy(sql`rowid`).all(),
    today: json<CopyDay>(getCopyMeta(db, 'today')),
    previousDay: json<CopyDay>(getCopyMeta(db, 'previousDay')),
  };
}

export function insertCopyOrder(db: Db, o: CopyOrder): void {
  const { contributors, ...rest } = o;
  db.insert(copyOrders).values({ ...rest, contributorsJson: JSON.stringify(contributors) }).run();
}

export function insertCopyFunding(db: Db, rows: CopyFundingRow[]): void {
  if (rows.length) db.insert(copyFunding).values(rows).run();
}

export function insertCopyEquity(db: Db, row: CopyEquityRow): void {
  db.insert(copyEquity).values(row).onConflictDoUpdate({ target: copyEquity.time, set: row }).run();
}

export function insertCopyJournal(db: Db, e: JournalEntry): void {
  db.insert(copyJournal).values(e).run();
}

/** Dernières lignes du journal, la plus récente d'abord. */
export function latestCopyJournal(db: Db, limit: number): JournalEntry[] {
  return db.select({ time: copyJournal.time, kind: copyJournal.kind, message: copyJournal.message }).from(copyJournal)
    .orderBy(desc(copyJournal.time), desc(copyJournal.id)).limit(limit).all()
    .map((e) => ({ ...e, kind: e.kind as JournalKind }));
}

export function saveCopyLive(db: Db, live: LiveSnapshot): void {
  setCopyMeta(db, 'live', JSON.stringify(live));
}

const toOrderRow = (r: typeof copyOrders.$inferSelect): CopyOrderRow => {
  const { contributorsJson, ...rest } = r;
  return { ...rest, reason: r.reason as OrderReason, contributors: JSON.parse(contributorsJson) as Contribution[] };
};

export function listCopyOrdersSince(db: Db, since: number): CopyOrderRow[] {
  return db.select().from(copyOrders).where(gte(copyOrders.time, since))
    .orderBy(asc(copyOrders.time), asc(copyOrders.id)).all().map(toOrderRow);
}

/** Équité depuis `since`, échantillonnée à `maxPoints` environ ; le dernier point est toujours gardé. */
export function getCopyEquity(db: Db, since: number, maxPoints: number): { time: number; value: number }[] {
  const rows = db.select({ time: copyEquity.time, value: copyEquity.equity }).from(copyEquity)
    .where(gte(copyEquity.time, since)).orderBy(asc(copyEquity.time)).all();
  if (rows.length <= maxPoints) return rows;
  const step = Math.ceil(rows.length / maxPoints);
  const out = rows.filter((_, i) => i % step === 0);
  if (out.at(-1) !== rows.at(-1)) out.push(rows.at(-1)!);
  return out;
}

/** Funding reçu (> 0) ou payé (< 0) sur [from, to). */
export function sumCopyFundingBetween(db: Db, from: number, to: number): number {
  return db.select({ v: sql<number>`coalesce(sum(${copyFunding.amount}), 0)` }).from(copyFunding)
    .where(and(gte(copyFunding.time, from), lt(copyFunding.time, to))).get()!.v;
}

export function getCopyOverview(db: Db, opts: { orderLimit: number; journalLimit: number; now: number }): CopyOverview {
  const orderSums = db.select({
    fees: sql<number>`coalesce(sum(${copyOrders.fee}), 0)`,
    slippage: sql<number>`coalesce(sum(${copyOrders.slippage}), 0)`,
    avgLagMs: sql<number | null>`avg(${copyOrders.lagMs})`,
  }).from(copyOrders).get()!;
  const funding = db.select({ v: sql<number>`coalesce(sum(${copyFunding.amount}), 0)` }).from(copyFunding).get()!.v;
  const funding24h = db.select({ v: sql<number>`coalesce(sum(${copyFunding.amount}), 0)` }).from(copyFunding)
    .where(gte(copyFunding.time, opts.now - 86_400_000)).get()!.v;
  return {
    live: json<LiveSnapshot>(getCopyMeta(db, 'live')),
    today: json<CopyDay>(getCopyMeta(db, 'today')),
    orders: db.select().from(copyOrders).orderBy(desc(copyOrders.time), desc(copyOrders.id)).limit(opts.orderLimit)
      .all().map(toOrderRow),
    journal: latestCopyJournal(db, opts.journalLimit),
    costs: { fees: orderSums.fees, slippage: orderSums.slippage, funding, funding24h, avgLagMs: orderSums.avgLagMs },
  };
}
