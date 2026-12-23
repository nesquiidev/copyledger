import type { Book } from '../types';
import type { FillResult } from './types';

/** Ordre au marché simulé : parcourt le carnet jusqu'à remplir `sz` (> 0 achat, < 0 vente). */
export function simulateMarketOrder(book: Book, sz: number, feeRate: number): FillResult | null {
  const bestBid = book.bids[0]?.px;
  const bestAsk = book.asks[0]?.px;
  const levels = sz > 0 ? book.asks : book.bids;
  if (sz === 0 || levels.length === 0 || bestBid === undefined || bestAsk === undefined) return null;
  const midPx = (bestBid + bestAsk) / 2;
  let remaining = Math.abs(sz);
  let filled = 0;
  let cost = 0;
  for (const l of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.sz);
    filled += take;
    cost += take * l.px;
    remaining -= take;
  }
  if (filled === 0) return null;
  const avgPx = cost / filled;
  const dir = Math.sign(sz);
  return {
    sz: dir * filled,
    avgPx,
    midPx,
    slippage: dir * (avgPx - midPx) * filled,
    fee: cost * feeRate,
    partial: remaining > 1e-12 * Math.abs(sz),
  };
}
