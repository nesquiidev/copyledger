import type { Filters, Weights } from '../config';
import type { Candidate, LeaderboardEntry, MetricKey, Metrics, ScoredWallet, Selection } from '../types';

const LOWER_IS_BETTER: ReadonlySet<MetricKey> = new Set(['maxDrawdown', 'avgLeverage']);

export function prefilter(
  entries: LeaderboardEntry[],
  opts: { minAccountValue: number; candidatePoolSize: number },
): LeaderboardEntry[] {
  return entries
    .filter((e) => e.accountValue >= opts.minAccountValue && e.roi30d > 0 && e.roiAllTime > 0 && e.vlm30d > 0)
    .sort((a, b) => b.pnl30d - a.pnl30d)
    .slice(0, opts.candidatePoolSize);
}

/** Filtres que le wallet ne passe pas (vide = retenu). */
export function rejectReasons(m: Metrics, f: Filters): (keyof Filters)[] {
  const out: (keyof Filters)[] = [];
  if (!(m.accountValue >= f.minAccountValue)) out.push('minAccountValue');
  if (!(m.tradeCount >= f.minTradeCount)) out.push('minTradeCount');
  if (!(m.avgHoldMinutes >= f.minAvgHoldMinutes)) out.push('minAvgHoldMinutes');
  if (!(m.maxDrawdown <= f.maxDrawdownLimit)) out.push('maxDrawdownLimit');
  if (!(m.avgLeverage <= f.maxAvgLeverage)) out.push('maxAvgLeverage');
  // La réussite ne compte que les trades clôturés : 100 % avec un gros drawdown = pertes non coupées.
  if (m.winRate >= f.perfectWinRate && !(m.maxDrawdown <= f.maxDrawdownWhenPerfect)) out.push('maxDrawdownWhenPerfect');
  return out;
}

export function passesFilters(m: Metrics, f: Filters): boolean {
  return rejectReasons(m, f).length === 0;
}

export function percentileRanks(values: number[]): number[] {
  const n = values.length;
  if (n === 1) return [1];
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(n);
  let k = 0;
  while (k < n) {
    let j = k;
    while (j + 1 < n && idx[j + 1]!.v === idx[k]!.v) j++;
    const r = (k + j) / 2 / (n - 1);
    for (let x = k; x <= j; x++) ranks[idx[x]!.i] = r;
    k = j + 1;
  }
  return ranks;
}

export function scoreCandidates(cands: Candidate[], weights: Weights): ScoredWallet[] {
  if (cands.length === 0) return [];
  const keys = Object.keys(weights) as MetricKey[];
  const totalWeight = keys.reduce((s, k) => s + weights[k], 0);
  const raw = new Array<number>(cands.length).fill(0);
  for (const k of keys) {
    if (weights[k] === 0) continue;
    percentileRanks(cands.map((c) => c.metrics[k])).forEach((r, i) => {
      raw[i]! += weights[k] * (LOWER_IS_BETTER.has(k) ? 1 - r : r);
    });
  }
  return cands
    .map((c, i) => ({ ...c, score: totalWeight > 0 ? raw[i]! / totalWeight : 0 }))
    .sort((a, b) => b.score - a.score)
    .map((c, i) => ({ ...c, rank: i + 1 }));
}

export function selectTracked(
  scored: ScoredWallet[],
  pinned: string[],
  opts: { trackedCount: number; websocketCount: number },
): Selection[] {
  const byAddress = new Map(scored.map((s) => [s.address, s]));
  const toSel = (address: string, mode: Selection['mode']): Selection => {
    const s = byAddress.get(address);
    return { address, mode, rank: s?.rank ?? null, score: s?.score ?? null, metrics: s?.metrics ?? null };
  };
  const ws = scored.slice(0, opts.websocketCount).map((s) => toSel(s.address, 'ws'));
  const taken = new Set(ws.map((s) => s.address));
  const poll: Selection[] = [];
  for (const a of pinned) {
    if (taken.has(a)) continue;
    poll.push(toSel(a, 'poll'));
    taken.add(a);
  }
  for (const s of scored.slice(opts.websocketCount)) {
    if (ws.length + poll.length >= opts.trackedCount) break;
    if (taken.has(s.address)) continue;
    poll.push(toSel(s.address, 'poll'));
    taken.add(s.address);
  }
  return [...ws, ...poll];
}
