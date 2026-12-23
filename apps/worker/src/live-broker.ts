import { ApiRequestError } from '@nktkas/hyperliquid/api/exchange';
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import type { MarketInfo } from '@copyledger/core/types';

/** Longueur maximale d'un message d'erreur transmis au journal ou aux alertes (le SDK peut y mettre la requête). */
const MAX_ERROR_LENGTH = 200;

/** Message d'erreur court et sûr à journaliser : seul `message`, tronqué. */
export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'erreur inconnue';
  return message.slice(0, MAX_ERROR_LENGTH);
}

/** Sous-ensemble de l'`ExchangeClient` du SDK dont on a besoin, injectable pour les tests. */
export interface ExchangeLike {
  order(p: {
    orders: { a: number; b: boolean; p: string; s: string; r: boolean; t: { limit: { tif: 'Ioc' } } }[];
    grouping: 'na';
  }): Promise<unknown>;
  updateLeverage(p: { asset: number; isCross: boolean; leverage: number }): Promise<unknown>;
}

export interface LiveState {
  positions: { coin: string; szi: number; entryPx: number }[];
  accountValue: number;
}

export interface LiveOrder {
  coin: string;
  /** Taille signée : > 0 achat, < 0 vente. */
  sz: number;
  mid: number;
  /** L'ordre ne fait que réduire une position existante. */
  reduceOnly: boolean;
}

/**
 * `unavailable` : la crypto n'existe pas (ou n'a pas de prix) sur le réseau d'exécution ; rien n'a été envoyé.
 * `ambiguous` : issue inconnue (délai dépassé, réseau, réponse illisible), l'ordre est peut-être passé. Sans l'un ni l'autre :
 * refus certain, rien n'a été exécuté.
 */
export type SendResult = { ok: true; sz: number; avgPx: number } | { ok: false; error: string; unavailable?: true; ambiguous?: true };

export interface LiveBrokerDeps {
  /** Adresse du compte principal (pas celle de l'API wallet), lue pour la synchronisation. */
  address: string;
  exchange: ExchangeLike;
  fetchState: (address: string) => Promise<{ positions: { coin: string; szi: number; entryPx: number }[]; accountValue: number | null }>;
  /**
   * Réseau d'exécution distinct des données copiées (testnet) : ses propres index d'actifs, pas de taille et
   * prix. Absent : on exécute là où on lit (mainnet), avec le marché et le prix médian fournis.
   */
  venue?: {
    markets: () => Promise<Record<string, MarketInfo>>;
    mids: () => Promise<Record<string, number>>;
  };
}

/** Durée de validité de la liste des marchés du réseau d'exécution. */
const VENUE_MARKETS_TTL_MS = 3_600_000;

/**
 * Accès au vrai compte Hyperliquid : lecture de l'état et envoi d'ordres signés.
 * Ne reçoit jamais la clé privée : seul `exchange` (créé par main.ts) signe.
 */
export class LiveBroker {
  private readonly leverageSet = new Set<string>();
  private venueMarkets: { at: number; markets: Record<string, MarketInfo> } | null = null;

  constructor(private readonly deps: LiveBrokerDeps, private readonly now: () => number = Date.now) {}

  /** Marché du réseau d'exécution : celui fourni, ou celui du réseau de test quand il y en a un. */
  private async venueMarket(coin: string, market: MarketInfo): Promise<MarketInfo | { error: string; unavailable?: true }> {
    const venue = this.deps.venue;
    if (!venue) return market;
    try {
      if (!this.venueMarkets || this.now() - this.venueMarkets.at > VENUE_MARKETS_TTL_MS) {
        this.venueMarkets = { at: this.now(), markets: await venue.markets() };
      }
    } catch (err) {
      return { error: errorText(err) };
    }
    return this.venueMarkets.markets[coin] ?? { error: `${coin} absent du réseau de test`, unavailable: true };
  }

  /** Positions réelles et valeur du compte perps ; lève une erreur si la valeur manque. */
  async sync(): Promise<LiveState> {
    const st = await this.deps.fetchState(this.deps.address);
    const accountValue = st.accountValue;
    if (accountValue === null || !Number.isFinite(accountValue) || accountValue <= 0) {
      throw new Error('valeur du compte réel absente ou nulle');
    }
    return {
      positions: st.positions
        .filter((p) => Number.isFinite(p.szi) && p.szi !== 0)
        .map((p) => ({ coin: p.coin, szi: p.szi, entryPx: p.entryPx })),
      accountValue,
    };
  }

  /** Marge cross au levier maximal du marché, une seule fois par crypto dans la vie du processus. */
  async ensureLeverage(coin: string, market: MarketInfo): Promise<{ ok: true } | { ok: false; error: string; unavailable?: true; ambiguous?: true }> {
    if (this.leverageSet.has(coin)) return { ok: true };
    const m = await this.venueMarket(coin, market);
    if ('error' in m) return { ok: false, ...m };
    market = m;
    if (market.asset === undefined) return { ok: false, error: 'index d’actif inconnu' };
    try {
      await this.deps.exchange.updateLeverage({ asset: market.asset, isCross: true, leverage: market.maxLeverage });
    } catch (err) {
      return failure(err);
    }
    this.leverageSet.add(coin);
    return { ok: true };
  }

  /** Ordre IOC limite à `mid × (1 ± maxSlippage)` ; renvoie la taille remplie (positive) et le prix moyen. */
  async send(o: LiveOrder, market: MarketInfo, maxSlippage: number): Promise<SendResult> {
    const m = await this.venueMarket(o.coin, market);
    if ('error' in m) return { ok: false, ...m };
    market = m;
    if (this.deps.venue) {
      // Les prix du réseau de test s'écartent de ceux du vrai marché : la limite se cale sur les siens.
      let mid: number | undefined;
      try {
        mid = (await this.deps.venue.mids())[o.coin];
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
      if (mid === undefined || !Number.isFinite(mid) || mid <= 0) return { ok: false, error: `prix de ${o.coin} absent du réseau de test`, unavailable: true };
      o = { ...o, mid };
    }
    if (market.asset === undefined) return { ok: false, error: 'index d’actif inconnu' };
    const buy = o.sz > 0;
    let p: string;
    let s: string;
    try {
      p = formatPrice(o.mid * (buy ? 1 + maxSlippage : 1 - maxSlippage), market.szDecimals, 'perp');
      // formatSize tronque : on arrondit d'abord aux décimales du marché pour effacer l'erreur de virgule flottante.
      s = formatSize(Math.abs(o.sz).toFixed(market.szDecimals), market.szDecimals);
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
    // L'arrondi du prix (5 chiffres significatifs, décimales limitées) peut l'éloigner du glissement voulu,
    // voire le ramener du mauvais côté du prix médian : on refuse plutôt que d'envoyer.
    const px = Number(p);
    if (!(Math.abs(px / o.mid - 1) <= maxSlippage * 1.5) || (buy ? px <= o.mid : px >= o.mid)) {
      return { ok: false, error: 'prix hors bornes après arrondi' };
    }
    let res: unknown;
    try {
      res = await this.deps.exchange.order({
        orders: [{ a: market.asset, b: buy, p, s, r: o.reduceOnly, t: { limit: { tif: 'Ioc' } } }],
        grouping: 'na',
      });
    } catch (err) {
      return failure(err);
    }
    return readOrderResponse(res);
  }
}

/** Échec d'un envoi : le SDK lève aussi une erreur quand Hyperliquid a répondu « non », seul cas où l'on sait que rien n'est passé. */
function failure(err: unknown): { ok: false; error: string; ambiguous?: true } {
  return { ok: false, error: errorText(err), ...(err instanceof ApiRequestError ? {} : { ambiguous: true as const }) };
}

/** Lecture prudente de la réponse : seul un statut `filled` avec une taille positive compte comme exécuté. */
function readOrderResponse(res: unknown): SendResult {
  const r = res as { status?: unknown; response?: unknown } | null;
  if (!r || typeof r !== 'object' || r.status !== 'ok') {
    if (r && typeof r === 'object' && r.status === 'err' && typeof r.response === 'string') return { ok: false, error: errorText(r.response) };
    return { ok: false, error: 'réponse non ok', ambiguous: true };
  }
  const statuses = (r.response as { data?: { statuses?: unknown } } | undefined)?.data?.statuses;
  const first: unknown = Array.isArray(statuses) ? statuses[0] : undefined;
  if (first && typeof first === 'object') {
    if ('error' in first && typeof first.error === 'string') return { ok: false, error: errorText(first.error) };
    if ('filled' in first && first.filled && typeof first.filled === 'object') {
      const f = first.filled as { totalSz?: unknown; avgPx?: unknown };
      const sz = Number(f.totalSz);
      const avgPx = Number(f.avgPx);
      if (Number.isFinite(sz) && sz > 0 && Number.isFinite(avgPx) && avgPx > 0) return { ok: true, sz, avgPx };
    }
  }
  return { ok: false, error: 'aucune exécution confirmée', ambiguous: true };
}
