import type { MarketInfo } from '../types';
import type { CopiedTrader, CopyPosition, PlannedOrder, Target } from './types';

/** Positions d'un trader que la copie suit : toutes, ou — en sortie douce — seulement ce qu'il détenait à sa sortie, sans l'augmenter. */
export function copiedPositions(t: CopiedTrader): { coin: string; szi: number }[] {
  if (!t.exitCaps) return t.positions.filter((p) => p.szi);
  const caps = t.exitCaps;
  return t.positions.flatMap((p) => {
    const cap = caps[p.coin];
    if (!p.szi || !cap || Math.sign(p.szi) !== Math.sign(cap)) return [];
    return [{ coin: p.coin, szi: Math.sign(cap) * Math.min(Math.abs(p.szi), Math.abs(cap)) }];
  });
}

/** Cible par crypto : somme des positions des traders, chacune × (part ÷ valeur de son compte perps). */
export function computeTargets(traders: CopiedTrader[], equity: number, slots: number): Map<string, Target> {
  const share = Math.max(0, equity) / slots;
  const parts = new Map<string, { address: string; rank: number; szi: number }[]>();
  for (const t of traders) {
    if (!(t.accountValue > 0)) continue;
    const ratio = Math.min(share / t.accountValue, t.exitRatio ?? Infinity);
    for (const p of copiedPositions(t)) {
      const list = parts.get(p.coin) ?? [];
      list.push({ address: t.address, rank: t.rank, szi: ratio * p.szi });
      parts.set(p.coin, list);
    }
  }
  const out = new Map<string, Target>();
  for (const [coin, list] of parts) {
    const total = list.reduce((s, x) => s + Math.abs(x.szi), 0);
    out.set(coin, {
      coin,
      szi: list.reduce((s, x) => s + x.szi, 0),
      contributors: list
        .map((x) => ({ address: x.address, rank: x.rank, share: Math.abs(x.szi) / total }))
        .sort((a, b) => b.share - a.share),
    });
  }
  return out;
}

/** Plafond d'exposition : réduit toutes les cibles dans la même proportion ; renvoie le facteur appliqué. */
export function capExposure(
  targets: Map<string, Target>, marks: Record<string, number>, equity: number, maxLeverage: number,
): number {
  let total = 0;
  for (const t of targets.values()) total += Math.abs(t.szi) * (marks[t.coin] ?? 0);
  const limit = maxLeverage * Math.max(0, equity);
  if (total === 0 || total <= limit) return 1;
  const factor = limit / total;
  for (const t of targets.values()) t.szi *= factor;
  return factor;
}

export interface PlanInput {
  targets: Map<string, Target>;
  positions: CopyPosition[];
  marks: Record<string, number>;
  markets: Record<string, MarketInfo>;
  minOrderUsd: number;
  rebalanceBand: number;
  stopped: boolean;
}

const roundSz = (x: number, decimals: number) => {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
};

/** Ordres pour rapprocher le compte des cibles ; les réductions d'abord (elles libèrent de la marge). */
export function planOrders(i: PlanInput): PlannedOrder[] {
  const current = (coin: string) => i.positions.find((p) => p.coin === coin)?.szi ?? 0;
  const coins = new Set([...i.targets.keys(), ...i.positions.map((p) => p.coin)]);
  const orders: PlannedOrder[] = [];
  for (const coin of coins) {
    const mark = i.marks[coin];
    const market = i.markets[coin];
    if (mark === undefined || !(mark > 0) || !market) continue;
    const cur = current(coin);
    const target = i.targets.get(coin);
    const contributors = target?.contributors ?? [];
    let tgt = roundSz(target?.szi ?? 0, market.szDecimals);
    if (i.stopped) tgt = cur > 0 ? Math.min(Math.max(tgt, 0), cur) : cur < 0 ? Math.max(Math.min(tgt, 0), cur) : 0;
    if (tgt === 0) {
      if (cur !== 0) orders.push({ coin, sz: -cur, reason: 'solde', contributors });
      continue;
    }
    const sz = roundSz(tgt - cur, market.szDecimals);
    if (sz === 0) continue;
    // Le minimum de 10 $ vaut pour tout ordre, réductions partielles comprises : Hyperliquid ne dispense du minimum que la
    // fermeture exacte d'une position en reduce-only (voir le solde complet plus haut). Un compte réel refuserait un ordre plus petit.
    if (Math.abs(sz) * mark < Math.max(i.minOrderUsd, i.rebalanceBand * Math.abs(tgt) * mark)) continue;
    orders.push({ coin, sz, reason: i.stopped ? 'stop journalier' : 'rééquilibrage', contributors });
  }
  const reduces = (o: PlannedOrder) => Math.abs(current(o.coin) + o.sz) < Math.abs(current(o.coin));
  return orders.sort((a, b) => Number(reduces(b)) - Number(reduces(a)));
}
