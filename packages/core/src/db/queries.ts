import { and, asc, count, desc, eq, gte, max, sql } from 'drizzle-orm';
import type { Db } from './index';
import { events, positions, scoreSnapshots, wallets } from './schema';
import type {
  Metrics, Position, ScoredWallet, Selection, Side, StoredEvent, TrackerEvent, WalletRow,
} from '../types';

type WalletRecord = typeof wallets.$inferSelect;
type EventRecord = typeof events.$inferSelect;

function toWalletRow(r: WalletRecord): WalletRow {
  return {
    address: r.address,
    pinned: r.pinned,
    tracked: r.tracked,
    mode: r.mode ?? null,
    rank: r.rank,
    score: r.score,
    metrics: r.metricsJson ? (JSON.parse(r.metricsJson) as Metrics) : null,
    lastSeenAt: r.lastSeenAt,
    updatedAt: r.updatedAt,
  };
}

function toStoredEvent(r: EventRecord): StoredEvent {
  return {
    id: r.id,
    type: r.type as StoredEvent['type'],
    address: r.address,
    coin: r.coin,
    side: (r.side as Side | null) ?? null,
    sizeUsd: r.sizeUsd,
    prevSzi: r.prevSzi,
    newSzi: r.newSzi,
    leverage: r.leverage,
    entryPx: r.entryPx,
    pnl: r.pnl,
    time: r.time,
    alerted: r.alerted,
  };
}

const rankOrder = [sql`${wallets.rank} IS NULL`, asc(wallets.rank), asc(wallets.address)];

export function getWallets(db: Db): WalletRow[] {
  return db.select().from(wallets).orderBy(...rankOrder).all().map(toWalletRow);
}

export function getWallet(db: Db, address: string): WalletRow | undefined {
  const r = db.select().from(wallets).where(eq(wallets.address, address)).get();
  return r ? toWalletRow(r) : undefined;
}

export function getTrackedWallets(db: Db): WalletRow[] {
  return db.select().from(wallets).where(eq(wallets.tracked, true)).orderBy(...rankOrder).all().map(toWalletRow);
}

export function getPinnedAddresses(db: Db): string[] {
  return db.select({ a: wallets.address }).from(wallets).where(eq(wallets.pinned, true)).all().map((r) => r.a);
}

export function setPinned(db: Db, address: string, pinned: boolean, now: number): void {
  db.insert(wallets)
    .values({ address, pinned, updatedAt: now })
    .onConflictDoUpdate({ target: wallets.address, set: { pinned, updatedAt: now } })
    .run();
}

export function trackManually(db: Db, address: string, now: number): void {
  db.update(wallets)
    .set({ tracked: true, mode: 'poll', updatedAt: now })
    .where(and(eq(wallets.address, address), eq(wallets.tracked, false)))
    .run();
}

export function applySelection(db: Db, selection: Selection[], now: number): void {
  db.transaction((tx) => {
    tx.update(wallets).set({ tracked: false, mode: null, rank: null, updatedAt: now }).run();
    for (const s of selection) {
      const values = {
        tracked: true,
        mode: s.mode,
        rank: s.rank,
        score: s.score,
        metricsJson: s.metrics ? JSON.stringify(s.metrics) : null,
        updatedAt: now,
      };
      tx.insert(wallets)
        .values({ address: s.address, ...values })
        .onConflictDoUpdate({ target: wallets.address, set: values })
        .run();
    }
  });
}

export function insertSnapshots(db: Db, scored: ScoredWallet[], now: number): void {
  if (scored.length === 0) return;
  db.insert(scoreSnapshots)
    .values(scored.map((s) => ({ address: s.address, time: now, score: s.score, metricsJson: JSON.stringify(s.metrics) })))
    .run();
}

export function getScoreHistory(db: Db, address: string): { time: number; score: number }[] {
  return db
    .select({ time: scoreSnapshots.time, score: scoreSnapshots.score })
    .from(scoreSnapshots)
    .where(eq(scoreSnapshots.address, address))
    .orderBy(asc(scoreSnapshots.time))
    .all();
}

export function getLastDiscoveryTime(db: Db): number | null {
  return db.select({ t: max(scoreSnapshots.time) }).from(scoreSnapshots).get()?.t ?? null;
}

export function replacePositions(db: Db, address: string, list: Position[], now: number): void {
  db.transaction((tx) => {
    tx.delete(positions).where(eq(positions.address, address)).run();
    if (list.length > 0) {
      tx.insert(positions).values(list.map((p) => ({ address, ...p, updatedAt: now }))).run();
    }
    tx.update(wallets).set({ lastSeenAt: now }).where(eq(wallets.address, address)).run();
  });
}

export function getPositions(db: Db, address: string): Position[] {
  return db
    .select({
      coin: positions.coin, szi: positions.szi, entryPx: positions.entryPx, leverage: positions.leverage,
      positionValue: positions.positionValue, unrealizedPnl: positions.unrealizedPnl, liquidationPx: positions.liquidationPx,
    })
    .from(positions)
    .where(eq(positions.address, address))
    .orderBy(desc(positions.positionValue))
    .all();
}

export function insertEvent(db: Db, ev: TrackerEvent, alerted: boolean): StoredEvent {
  const r = db.insert(events).values({ ...ev, alerted }).returning().get();
  return toStoredEvent(r);
}

const alertedSince = (since: number) => and(eq(events.alerted, true), gte(events.time, since));

/** Événements alertés depuis `since`, du plus récent au plus ancien. */
export function listAlertedEvents(db: Db, since: number, limit: number): StoredEvent[] {
  return db.select().from(events).where(alertedSince(since))
    .orderBy(desc(events.time), desc(events.id)).limit(limit).all().map(toStoredEvent);
}

/** Nombre d'événements alertés depuis `since`. */
export function countAlertedEvents(db: Db, since: number): number {
  return db.select({ n: count() }).from(events).where(alertedSince(since)).get()?.n ?? 0;
}

export function listRecentEvents(db: Db, limit: number, address?: string): StoredEvent[] {
  return db
    .select()
    .from(events)
    .where(address ? eq(events.address, address) : undefined)
    .orderBy(desc(events.time), desc(events.id))
    .limit(limit)
    .all()
    .map(toStoredEvent);
}
