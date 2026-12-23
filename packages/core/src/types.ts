export type Side = 'LONG' | 'SHORT';
export type TrackMode = 'ws' | 'poll';
export type Priority = 'high' | 'low';

export interface Position {
  coin: string;
  szi: number; // taille signée : > 0 long, < 0 short
  entryPx: number;
  leverage: number;
  positionValue: number; // notionnel en USD
  unrealizedPnl: number;
  liquidationPx: number | null;
}

export interface Fill {
  coin: string;
  px: number;
  sz: number;
  side: 'B' | 'A';
  time: number;
  startPosition: number;
  dir: string;
  closedPnl: number;
  fee: number;
  feeToken: string;
  liquidatedUser: string | null;
  /** Identifiant de l'ordre : les fills d'un même ordre forment un seul trade. */
  oid?: number;
}

export interface LeaderboardEntry {
  address: string;
  accountValue: number;
  pnl30d: number;
  roi30d: number;
  vlm30d: number;
  roiAllTime: number;
}

export interface HistoryPoint {
  time: number;
  value: number;
}

export interface PerpHistory {
  accountValue: HistoryPoint[];
  pnl: HistoryPoint[];
}

export interface Trade {
  coin: string;
  side: Side;
  /** Heure d'ouverture moyenne de la part fermée (null : ouverte avant l'historique). */
  openTime: number | null;
  closeTime: number;
  pnl: number; // PnL réalisé net des frais USDC de la part fermée
  peakNotional: number;
}

export interface Metrics {
  winRate: number;
  profitFactor: number;
  roi30d: number;
  roiAllTime: number;
  maxDrawdown: number;
  tradeCount: number;
  avgHoldMinutes: number;
  accountValue: number;
  avgLeverage: number;
}
export type MetricKey = keyof Metrics;

export interface Candidate {
  address: string;
  metrics: Metrics;
}
export interface ScoredWallet extends Candidate {
  score: number; // 0..1
  rank: number; // 1 = meilleur
}
export interface Selection {
  address: string;
  mode: TrackMode;
  rank: number | null;
  score: number | null;
  metrics: Metrics | null;
}

export type EventType =
  | 'OPEN'
  | 'CLOSE'
  | 'INCREASE'
  | 'DECREASE'
  | 'FLIP'
  | 'LIQUIDATION'
  | 'ENTER_TRACKING'
  | 'EXIT_TRACKING';

export interface TrackerEvent {
  type: EventType;
  address: string;
  coin: string | null;
  side: Side | null;
  sizeUsd: number | null;
  prevSzi: number | null;
  newSzi: number | null;
  leverage: number | null;
  entryPx: number | null;
  pnl: number | null;
  time: number;
}

export interface StoredEvent extends TrackerEvent {
  id: number;
  alerted: boolean;
}

export interface WalletRow {
  address: string;
  pinned: boolean;
  tracked: boolean;
  mode: TrackMode | null;
  rank: number | null;
  score: number | null;
  metrics: Metrics | null;
  lastSeenAt: number | null;
  updatedAt: number;
}

export interface WalletInfo {
  rank: number | null;
  score: number | null;
  mode: TrackMode | null;
  metrics: Metrics | null;
}

/** Message poussé par le worker sur le flux SSE. */
export type StreamMessage = { kind: 'event'; event: StoredEvent };

/** Niveau d'un carnet d'ordres. */
export interface BookLevel {
  px: number;
  sz: number;
}

/** Carnet d'ordres : meilleurs prix en premier de chaque côté. */
export interface Book {
  bids: BookLevel[];
  asks: BookLevel[];
}

/** Caractéristiques d'un marché perp. */
export interface MarketInfo {
  szDecimals: number;
  maxLeverage: number;
  /** Index d'actif pour l'envoi d'ordres (position dans l'univers, marchés délistés compris). */
  asset?: number;
}

/** Contexte courant d'un marché : taux de funding horaire, prix oracle et mark. */
export interface AssetCtx {
  funding: number;
  oraclePx: number;
  markPx: number;
}
