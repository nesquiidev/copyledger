import type { AssetCtx, Book, Fill, LeaderboardEntry, MarketInfo, PerpHistory, Position, Priority } from '../types';
import { parseAccountValue, parseClearinghouse, parseFill, parseL2Book, parseLeaderboard, parseMetaAndCtxs, parsePortfolio, pnlSince,
  type PortfolioWindow, type RawClearinghouse, type RawFill, type RawL2Book, type RawLeaderboardRow, type RawMetaAndCtxs, type RawPortfolio } from './parse';
import type { RateLimiter } from './rate-limiter';

const FILLS_PAGE = 2000;

export interface InfoClientOptions {
  limiter: RateLimiter;
  fetch?: typeof fetch;
  infoUrl?: string;
  leaderboardUrl?: string;
  penaltyMs?: number;
  /** Délai maximal d'une requête /info (défaut 15 s). */
  timeoutMs?: number;
  /** Attente avant de réessayer après une erreur réseau ou un timeout (défaut 2 s, doublée à chaque essai). */
  networkRetryMs?: number;
}

const NETWORK_ATTEMPTS = 3;
const LEADERBOARD_TIMEOUT_MS = 120_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class InfoClient {
  private readonly fetchFn: typeof fetch;
  private readonly infoUrl: string;
  private readonly leaderboardUrl: string;
  private readonly penaltyMs: number;
  private readonly timeoutMs: number;
  private readonly networkRetryMs: number;

  constructor(private readonly opts: InfoClientOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.infoUrl = opts.infoUrl ?? 'https://api.hyperliquid.xyz/info';
    this.leaderboardUrl = opts.leaderboardUrl ?? 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
    this.penaltyMs = opts.penaltyMs ?? 10_000;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.networkRetryMs = opts.networkRetryMs ?? 2000;
  }

  private async post<T>(body: { type: string } & Record<string, unknown>, weight: number, priority: Priority): Promise<T> {
    let networkFailures = 0;
    for (let attempt = 0; ; attempt++) {
      await this.opts.limiter.acquire(weight, priority);
      let res: Response;
      try {
        res = await this.fetchFn(this.infoUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        // Réseau coupé ou requête bloquée : on réessaie un peu plus tard, puis on abandonne.
        if (++networkFailures >= NETWORK_ATTEMPTS) throw err;
        await pause(this.networkRetryMs * 2 ** (networkFailures - 1));
        continue;
      }
      if (res.status === 429 && attempt < 3) {
        this.opts.limiter.penalize(this.penaltyMs);
        continue;
      }
      if (!res.ok) throw new Error(`Hyperliquid info ${body.type}: HTTP ${res.status}`);
      return (await res.json()) as T;
    }
  }

  async clearinghouseState(user: string, priority: Priority = 'high'): Promise<Position[]> {
    return (await this.accountState(user, priority)).positions;
  }

  /** Positions et valeur du compte perps, en une seule requête (poids 2). */
  async accountState(user: string, priority: Priority = 'high'): Promise<{ positions: Position[]; accountValue: number | null }> {
    const raw = await this.post<RawClearinghouse>({ type: 'clearinghouseState', user }, 2, priority);
    return { positions: parseClearinghouse(raw), accountValue: parseAccountValue(raw) };
  }

  /** Prix moyen de chaque marché (poids 2). */
  async allMids(priority: Priority = 'high'): Promise<Record<string, number>> {
    const raw = await this.post<Record<string, string>>({ type: 'allMids' }, 2, priority);
    return Object.fromEntries(
      Object.entries(raw).map(([coin, px]) => [coin, Number(px)] as const).filter(([, v]) => Number.isFinite(v) && v > 0),
    );
  }

  /** Carnet d'ordres d'une crypto, 20 niveaux par côté (poids 2). */
  async l2Book(coin: string, priority: Priority = 'high'): Promise<Book> {
    return parseL2Book(await this.post<RawL2Book>({ type: 'l2Book', coin }, 2, priority));
  }

  /** Marchés perp (décimales, levier max) et leur contexte : funding horaire, prix oracle et mark (poids 20). */
  async marketsAndCtxs(priority: Priority = 'low'): Promise<{ markets: Record<string, MarketInfo>; ctxs: Record<string, AssetCtx> }> {
    return parseMetaAndCtxs(await this.post<RawMetaAndCtxs>({ type: 'metaAndAssetCtxs' }, 20, priority));
  }

  async portfolio(user: string, priority: Priority = 'low', window: PortfolioWindow = 'perpAllTime'): Promise<PerpHistory> {
    return parsePortfolio(await this.post<RawPortfolio>({ type: 'portfolio', user }, 20, priority), window);
  }

  /** Gain réel du compte perps depuis `since` (24 h au plus), hors dépôts et retraits ; null s'il est inconnu (poids 20). */
  async dayPnl(user: string, since: number, priority: Priority = 'high'): Promise<number | null> {
    return pnlSince((await this.portfolio(user, priority, 'perpDay')).pnl, since);
  }

  /** Les 2000 fills les plus récents (du plus ancien au plus récent). */
  async recentFills(user: string, priority: Priority = 'low'): Promise<Fill[]> {
    const raw = await this.post<RawFill[]>({ type: 'userFills', user }, 120, priority);
    return raw.map(parseFill).sort((a, b) => a.time - b.time);
  }

  async fillsSince(user: string, startTime: number, maxPages: number, priority: Priority = 'low'): Promise<Fill[]> {
    const out: Fill[] = [];
    let from = startTime;
    for (let page = 0; page < maxPages; page++) {
      const raw = await this.post<RawFill[]>({ type: 'userFillsByTime', user, startTime: from }, 120, priority);
      const last = raw[raw.length - 1];
      const isLastPage = page === maxPages - 1;
      if (raw.length < FILLS_PAGE || !last || isLastPage) {
        out.push(...raw.map(parseFill));
        break;
      }
      // Page pleine : les fills de la dernière milliseconde peuvent déborder sur la page suivante.
      // On les retire ici et on reprend à cette milliseconde (ils reviendront), sauf si toute la
      // page partage la même milliseconde (on garde tout et on avance de 1 pour progresser).
      const firstOfLastMs = raw.findIndex((f) => f.time === last.time);
      if (firstOfLastMs === 0) {
        out.push(...raw.map(parseFill));
        from = last.time + 1;
      } else {
        out.push(...raw.slice(0, firstOfLastMs).map(parseFill));
        from = last.time;
      }
    }
    return out;
  }

  async leaderboard(): Promise<LeaderboardEntry[]> {
    const res = await this.fetchFn(this.leaderboardUrl, { signal: AbortSignal.timeout(LEADERBOARD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Hyperliquid leaderboard: HTTP ${res.status}`);
    return parseLeaderboard((await res.json()) as { leaderboardRows: RawLeaderboardRow[] });
  }
}
