import type { AssetCtx, Book, BookLevel, Fill, LeaderboardEntry, MarketInfo, PerpHistory, Position } from '../types';

export interface RawPosition {
  coin: string;
  szi: string;
  leverage: { type: string; value: number };
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  liquidationPx: string | null;
}
export interface RawClearinghouse {
  assetPositions: { type: string; position: RawPosition }[];
  marginSummary?: { accountValue?: string };
  [k: string]: unknown;
}
export interface RawFill {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  fee: string;
  feeToken: string;
  oid?: number;
  liquidation?: { liquidatedUser?: string; markPx?: string; method?: string } | null;
  [k: string]: unknown;
}
export type RawWindowPerf = { pnl: string; roi: string; vlm: string };
export interface RawLeaderboardRow {
  ethAddress: string;
  accountValue: string;
  windowPerformances: [string, RawWindowPerf][];
  [k: string]: unknown;
}
export type RawPortfolio = [string, { accountValueHistory: [number, string][]; pnlHistory: [number, string][]; vlm: string }][];

/** Valeur du compte perps (marge + PnL latent) ; null si absente ou invalide. */
export function parseAccountValue(raw: RawClearinghouse): number | null {
  const v = Number(raw.marginSummary?.accountValue);
  return Number.isFinite(v) && raw.marginSummary?.accountValue !== undefined ? v : null;
}

export function parseClearinghouse(raw: RawClearinghouse): Position[] {
  return raw.assetPositions.map(({ position: p }) => ({
    coin: p.coin,
    szi: Number(p.szi),
    entryPx: Number(p.entryPx ?? 0),
    leverage: p.leverage.value,
    positionValue: Number(p.positionValue),
    unrealizedPnl: Number(p.unrealizedPnl),
    liquidationPx: p.liquidationPx == null ? null : Number(p.liquidationPx),
  }));
}

export function parseFill(raw: RawFill): Fill {
  return {
    coin: raw.coin,
    px: Number(raw.px),
    sz: Number(raw.sz),
    side: raw.side,
    time: raw.time,
    startPosition: Number(raw.startPosition),
    dir: raw.dir,
    closedPnl: Number(raw.closedPnl),
    fee: Number(raw.fee),
    feeToken: raw.feeToken,
    liquidatedUser: raw.liquidation?.liquidatedUser?.toLowerCase() ?? null,
    ...(typeof raw.oid === 'number' ? { oid: raw.oid } : {}),
  };
}

export function parseLeaderboard(raw: { leaderboardRows: RawLeaderboardRow[] }): LeaderboardEntry[] {
  return raw.leaderboardRows.map((r) => {
    const w = new Map(r.windowPerformances);
    const month = w.get('month');
    const all = w.get('allTime');
    return {
      address: r.ethAddress.toLowerCase(),
      accountValue: Number(r.accountValue),
      pnl30d: Number(month?.pnl ?? 0),
      roi30d: Number(month?.roi ?? 0),
      vlm30d: Number(month?.vlm ?? 0),
      roiAllTime: Number(all?.roi ?? 0),
    };
  });
}

/**
 * Gain du compte perps depuis `since`, d'après l'historique d'Hyperliquid, qui exclut dépôts, retraits et passages entre spot et
 * perps (invisibles sur un compte « unifié »). Points espacés d'environ 2 h : la valeur de départ est interpolée. Null sans historique.
 */
export function pnlSince(pnl: { time: number; value: number }[], since: number): number | null {
  const last = pnl[pnl.length - 1];
  if (!last || !pnl.every((p) => Number.isFinite(p.value))) return null;
  const k = pnl.findIndex((p) => p.time >= since);
  if (k === -1) return null; // rien depuis `since`
  const after = pnl[k]!;
  const before = pnl[k - 1];
  const base = before ? before.value + ((after.value - before.value) * (since - before.time)) / (after.time - before.time) : after.value;
  return last.value - base;
}

export type PortfolioWindow = 'perpAllTime' | 'perpMonth' | 'perpDay';

export function parsePortfolio(raw: RawPortfolio, window: PortfolioWindow = 'perpAllTime'): PerpHistory {
  const w = new Map(raw).get(window);
  const pts = (list: [number, string][] | undefined) => (list ?? []).map(([time, v]) => ({ time, value: Number(v) }));
  return { accountValue: pts(w?.accountValueHistory), pnl: pts(w?.pnlHistory) };
}

interface RawLevel { px: string; sz: string; n: number }
export interface RawL2Book {
  coin: string;
  time: number;
  levels: [RawLevel[], RawLevel[]];
}
export type RawMetaAndCtxs = [
  { universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] },
  { funding: string; oraclePx: string; markPx: string }[],
];

const toLevel = (l: RawLevel): BookLevel => ({ px: Number(l.px), sz: Number(l.sz) });
const validLevel = (l: BookLevel) => Number.isFinite(l.px) && l.px > 0 && Number.isFinite(l.sz) && l.sz > 0;

export function parseL2Book(raw: RawL2Book): Book {
  return { bids: raw.levels[0].map(toLevel).filter(validLevel), asks: raw.levels[1].map(toLevel).filter(validLevel) };
}

export function parseMetaAndCtxs(raw: RawMetaAndCtxs): { markets: Record<string, MarketInfo>; ctxs: Record<string, AssetCtx> } {
  const markets: Record<string, MarketInfo> = {};
  const ctxs: Record<string, AssetCtx> = {};
  raw[0].universe.forEach((u, i) => {
    if (u.isDelisted) return;
    markets[u.name] = { szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, asset: i };
    const c = raw[1][i];
    if (!c) return;
    const ctx = { funding: Number(c.funding), oraclePx: Number(c.oraclePx), markPx: Number(c.markPx) };
    if (Number.isFinite(ctx.funding) && ctx.oraclePx > 0 && ctx.markPx > 0) ctxs[u.name] = ctx;
  });
  return { markets, ctxs };
}
