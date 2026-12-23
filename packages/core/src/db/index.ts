import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema>;
export * from './queries';
export * from './copy-queries';
export * from './supervisor-queries';
export * from './watch-queries';
export * from './validation-queries';
export * from './dossier-data';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,
  pinned INTEGER NOT NULL DEFAULT 0,
  tracked INTEGER NOT NULL DEFAULT 0,
  mode TEXT,
  rank INTEGER,
  score REAL,
  metrics_json TEXT,
  last_seen_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS score_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL,
  time INTEGER NOT NULL,
  score REAL NOT NULL,
  metrics_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS score_snapshots_address ON score_snapshots(address, time);
CREATE TABLE IF NOT EXISTS positions (
  address TEXT NOT NULL,
  coin TEXT NOT NULL,
  szi REAL NOT NULL,
  entry_px REAL NOT NULL,
  leverage REAL NOT NULL,
  position_value REAL NOT NULL,
  unrealized_pnl REAL NOT NULL,
  liquidation_px REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (address, coin)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  address TEXT NOT NULL,
  coin TEXT,
  side TEXT,
  size_usd REAL,
  prev_szi REAL,
  new_szi REAL,
  leverage REAL,
  entry_px REAL,
  pnl REAL,
  time INTEGER NOT NULL,
  alerted INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_time ON events(time);
CREATE INDEX IF NOT EXISTS events_address ON events(address, time);
CREATE TABLE IF NOT EXISTS copy_positions (
  coin TEXT PRIMARY KEY,
  szi REAL NOT NULL,
  entry_px REAL NOT NULL,
  opened_at INTEGER NOT NULL,
  funding REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS copy_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  coin TEXT NOT NULL,
  sz REAL NOT NULL,
  avg_px REAL NOT NULL,
  mid_px REAL NOT NULL,
  slippage REAL NOT NULL,
  fee REAL NOT NULL,
  realized_pnl REAL NOT NULL,
  reason TEXT NOT NULL,
  contributors_json TEXT NOT NULL,
  lag_ms INTEGER
);
CREATE INDEX IF NOT EXISTS copy_orders_time ON copy_orders(time);
CREATE TABLE IF NOT EXISTS copy_funding (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  coin TEXT NOT NULL,
  rate REAL NOT NULL,
  amount REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS copy_funding_time ON copy_funding(time);
CREATE TABLE IF NOT EXISTS copy_equity (
  time INTEGER PRIMARY KEY,
  equity REAL NOT NULL,
  balance REAL NOT NULL,
  margin REAL NOT NULL,
  exposure REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS copy_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS copy_journal_time ON copy_journal(time);
CREATE TABLE IF NOT EXISTS copy_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS copy_supervisor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  coin TEXT NOT NULL,
  sz REAL NOT NULL,
  value_usd REAL NOT NULL,
  ref_px REAL NOT NULL,
  decision TEXT,
  factor REAL,
  reason TEXT,
  failure TEXT,
  duration_ms INTEGER NOT NULL,
  mode TEXT NOT NULL,
  px_1h REAL,
  px_24h REAL
);
CREATE INDEX IF NOT EXISTS copy_supervisor_time ON copy_supervisor(time);
CREATE INDEX IF NOT EXISTS copy_supervisor_due ON copy_supervisor(time)
  WHERE decision IS NOT NULL AND (px_1h IS NULL OR px_24h IS NULL);
CREATE TABLE IF NOT EXISTS watch_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  value_before REAL,
  value_proposed REAL,
  reason TEXT NOT NULL,
  verdict TEXT,
  verdict_reason TEXT,
  failure TEXT,
  haiku_ms INTEGER NOT NULL,
  opus_ms INTEGER,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  applied_at INTEGER,
  cancelled_at INTEGER,
  positions_json TEXT,
  result_24h REAL,
  measure TEXT
);
CREATE INDEX IF NOT EXISTS watch_proposals_time ON watch_proposals(time);
CREATE INDEX IF NOT EXISTS watch_proposals_target ON watch_proposals(kind, target);
CREATE TABLE IF NOT EXISTS watch_overrides (
  setting TEXT PRIMARY KEY,
  value REAL NOT NULL,
  proposal_id INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS discovery_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_time INTEGER NOT NULL,
  address TEXT NOT NULL,
  raw_rank INTEGER NOT NULL,
  status TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  score REAL,
  score_rank INTEGER,
  tracked INTEGER NOT NULL,
  base_time INTEGER,
  base_pnl REAL,
  base_value REAL,
  metrics_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS discovery_candidates_run_address ON discovery_candidates(run_time, address);
CREATE TABLE IF NOT EXISTS candidate_outcomes (
  candidate_id INTEGER NOT NULL,
  horizon_days INTEGER NOT NULL,
  measured_at INTEGER NOT NULL,
  roi REAL,
  pnl REAL,
  status TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (candidate_id, horizon_days)
);
`;

/** Ouvre une base existante en lecture seule (contrôles et rapports), sans toucher au schéma ni au journal WAL du service. */
export function openDbReadonly(file: string): Database.Database {
  const sqlite = new Database(file, { readonly: true, fileMustExist: true });
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/** Comme `openDbReadonly`, enveloppée par Drizzle pour les requêtes typées des rapports (aucune écriture possible). */
export function openDbReadonlyDrizzle(file: string): Db {
  return drizzle(openDbReadonly(file), { schema });
}

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.exec(SCHEMA_SQL);
  return drizzle(sqlite, { schema });
}
