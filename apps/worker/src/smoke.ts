import { loadConfig } from '@copyledger/core/config';
import { InfoClient, RateLimiter } from '@copyledger/core/hyperliquid';
import { computeMetrics, estimateHoldMinutes, prefilter, reconstructTrades } from '@copyledger/core/scoring';
import { fromRoot } from './paths';

const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const client = new InfoClient({ limiter: new RateLimiter({ weightPerMinute: cfg.rateLimit.weightPerMinute }) });

const board = await client.leaderboard();
console.log(`classement : ${board.length} comptes`);
const wanted = process.argv[2]?.toLowerCase();
const entry = wanted
  ? board.find((e) => e.address === wanted)
  : prefilter(board, { minAccountValue: cfg.filters.minAccountValue, candidatePoolSize: 1 })[0];
if (!entry) throw new Error('adresse absente du classement');

const since = Date.now() - cfg.analysis.windowDays * 86_400_000;
const fills = (await client.recentFills(entry.address)).filter((f) => f.time >= since);
const trades = reconstructTrades(fills);
const metrics = computeMetrics({ trades, entry, holdMinutes: estimateHoldMinutes(fills), history: await client.portfolio(entry.address, 'low', 'perpMonth') });
const positions = await client.clearinghouseState(entry.address);
console.log({ address: entry.address, fills: fills.length, trades: trades.length, metrics, positions });
