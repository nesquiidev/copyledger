import { integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const wallets = sqliteTable('wallets', {
  address: text('address').primaryKey(),
  pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
  tracked: integer('tracked', { mode: 'boolean' }).notNull().default(false),
  mode: text('mode', { enum: ['ws', 'poll'] }),
  rank: integer('rank'),
  score: real('score'),
  metricsJson: text('metrics_json'),
  lastSeenAt: integer('last_seen_at'),
  updatedAt: integer('updated_at').notNull(),
});

export const scoreSnapshots = sqliteTable('score_snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  address: text('address').notNull(),
  time: integer('time').notNull(),
  score: real('score').notNull(),
  metricsJson: text('metrics_json').notNull(),
});

export const positions = sqliteTable(
  'positions',
  {
    address: text('address').notNull(),
    coin: text('coin').notNull(),
    szi: real('szi').notNull(),
    entryPx: real('entry_px').notNull(),
    leverage: real('leverage').notNull(),
    positionValue: real('position_value').notNull(),
    unrealizedPnl: real('unrealized_pnl').notNull(),
    liquidationPx: real('liquidation_px'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.address, t.coin] })],
);

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  type: text('type').notNull(),
  address: text('address').notNull(),
  coin: text('coin'),
  side: text('side'),
  sizeUsd: real('size_usd'),
  prevSzi: real('prev_szi'),
  newSzi: real('new_szi'),
  leverage: real('leverage'),
  entryPx: real('entry_px'),
  pnl: real('pnl'),
  time: integer('time').notNull(),
  alerted: integer('alerted', { mode: 'boolean' }).notNull(),
});

export const copyPositions = sqliteTable('copy_positions', {
  coin: text('coin').primaryKey(),
  szi: real('szi').notNull(),
  entryPx: real('entry_px').notNull(),
  openedAt: integer('opened_at').notNull(),
  funding: real('funding').notNull(),
});

export const copyOrders = sqliteTable('copy_orders', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  time: integer('time').notNull(),
  coin: text('coin').notNull(),
  sz: real('sz').notNull(),
  avgPx: real('avg_px').notNull(),
  midPx: real('mid_px').notNull(),
  slippage: real('slippage').notNull(),
  fee: real('fee').notNull(),
  realizedPnl: real('realized_pnl').notNull(),
  reason: text('reason').notNull(),
  contributorsJson: text('contributors_json').notNull(),
  lagMs: integer('lag_ms'),
});

export const copyFunding = sqliteTable('copy_funding', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  time: integer('time').notNull(),
  coin: text('coin').notNull(),
  rate: real('rate').notNull(),
  amount: real('amount').notNull(),
});

export const copyEquity = sqliteTable('copy_equity', {
  time: integer('time').primaryKey(),
  equity: real('equity').notNull(),
  balance: real('balance').notNull(),
  margin: real('margin').notNull(),
  exposure: real('exposure').notNull(),
});

export const copyJournal = sqliteTable('copy_journal', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  time: integer('time').notNull(),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
});

export const copyMeta = sqliteTable('copy_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const copySupervisor = sqliteTable('copy_supervisor', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  time: integer('time').notNull(),
  coin: text('coin').notNull(),
  sz: real('sz').notNull(),
  valueUsd: real('value_usd').notNull(),
  refPx: real('ref_px').notNull(),
  decision: text('decision'),
  factor: real('factor'),
  reason: text('reason'),
  failure: text('failure'),
  durationMs: integer('duration_ms').notNull(),
  mode: text('mode').notNull(),
  px1h: real('px_1h'),
  px24h: real('px_24h'),
});

export const watchProposals = sqliteTable('watch_proposals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  time: integer('time').notNull(),
  kind: text('kind').notNull(),
  target: text('target').notNull(),
  valueBefore: real('value_before'),
  valueProposed: real('value_proposed'),
  reason: text('reason').notNull(),
  verdict: text('verdict'),
  verdictReason: text('verdict_reason'),
  failure: text('failure'),
  haikuMs: integer('haiku_ms').notNull(),
  opusMs: integer('opus_ms'),
  mode: text('mode').notNull(),
  status: text('status').notNull(),
  appliedAt: integer('applied_at'),
  cancelledAt: integer('cancelled_at'),
  positionsJson: text('positions_json'),
  result24h: real('result_24h'),
  measure: text('measure'),
});

export const watchOverrides = sqliteTable('watch_overrides', {
  setting: text('setting').primaryKey(),
  value: real('value').notNull(),
  proposalId: integer('proposal_id').notNull(),
  effectiveAt: integer('effective_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

/** Photo de chaque découverte : tous les candidats analysés, retenus ou rejetés (validation du score). */
export const discoveryCandidates = sqliteTable('discovery_candidates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runTime: integer('run_time').notNull(),
  address: text('address').notNull(),
  rawRank: integer('raw_rank').notNull(),
  status: text('status').notNull(),
  reasonsJson: text('reasons_json').notNull(),
  score: real('score'),
  scoreRank: integer('score_rank'),
  tracked: integer('tracked').notNull(),
  baseTime: integer('base_time'),
  basePnl: real('base_pnl'),
  baseValue: real('base_value'),
  metricsJson: text('metrics_json').notNull(),
});

/** ROI du compte d'un candidat, mesuré 7 ou 14 jours après la photo. */
export const candidateOutcomes = sqliteTable(
  'candidate_outcomes',
  {
    candidateId: integer('candidate_id').notNull(),
    horizonDays: integer('horizon_days').notNull(),
    measuredAt: integer('measured_at').notNull(),
    roi: real('roi'),
    pnl: real('pnl'),
    status: text('status').notNull(),
    note: text('note'),
  },
  (t) => [primaryKey({ columns: [t.candidateId, t.horizonDays] })],
);
