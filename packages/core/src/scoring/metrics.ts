import type { HistoryPoint, LeaderboardEntry, Metrics, PerpHistory, Trade } from '../types';

export const PROFIT_FACTOR_CAP = 10;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);

export function accountValueAt(points: HistoryPoint[], time: number, fallback: number): number {
  let v: number | null = null;
  for (const p of points) {
    if (p.time <= time) v = p.value;
    else break;
  }
  if (v !== null && v > 0) return v;
  return fallback > 0 ? fallback : 1;
}

function lastValueAtOrBefore(points: HistoryPoint[], time: number): number {
  let v = 0;
  for (const p of points) {
    if (p.time <= time) v = p.value;
    else break;
  }
  return v;
}

export function computeMaxDrawdown(h: PerpHistory): number {
  let peak = -Infinity;
  let peakTime = 0;
  let worst = 0;
  h.pnl.forEach((p) => {
    if (p.value > peak) {
      peak = p.value;
      peakTime = p.time;
      return;
    }
    const base = lastValueAtOrBefore(h.accountValue, peakTime);
    if (base > 0) worst = Math.max(worst, (peak - p.value) / base);
  });
  return Math.min(1, worst);
}

export function computeMetrics(input: {
  trades: Trade[];
  entry: LeaderboardEntry;
  history: PerpHistory;
  /** Durée moyenne estimée à partir des fills (loi de Little) ; sinon, moyenne des trades datés. */
  holdMinutes?: number;
}): Metrics {
  const { trades, entry, history } = input;
  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = sum(wins.map((t) => t.pnl));
  const grossLoss = -sum(trades.filter((t) => t.pnl < 0).map((t) => t.pnl));
  const profitFactor = grossLoss === 0
    ? (grossWin > 0 ? PROFIT_FACTOR_CAP : 0)
    : Math.min(PROFIT_FACTOR_CAP, grossWin / grossLoss);

  // Le classement compte le spot : la copie dimensionne sur le compte perps, donc le filtre aussi (dernier point de l'historique perps).
  const perpValue = history.accountValue.at(-1)?.value;

  return {
    winRate: trades.length ? wins.length / trades.length : 0,
    profitFactor,
    roi30d: entry.roi30d,
    roiAllTime: entry.roiAllTime,
    maxDrawdown: computeMaxDrawdown(history),
    tradeCount: trades.length,
    avgHoldMinutes: input.holdMinutes ?? mean(trades.flatMap((t) => (t.openTime === null ? [] : [(t.closeTime - t.openTime) / 60_000]))),
    accountValue: perpValue !== undefined && Number.isFinite(perpValue) ? perpValue : entry.accountValue,
    avgLeverage: mean(trades.map((t) => t.peakNotional / accountValueAt(history.accountValue, t.closeTime, entry.accountValue))),
  };
}
