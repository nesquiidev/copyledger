import { dec1 } from '../format';
import type { Book } from '../types';
import type { Target } from './types';

/** Partie d'un ordre qui réduit la position et partie qui l'ouvre ou l'augmente, toutes deux signées. */
export function splitOrder(cur: number, sz: number): { close: number; open: number } {
  if (cur === 0 || sz === 0 || Math.sign(sz) === Math.sign(cur)) return { close: 0, open: sz };
  const close = Math.sign(sz) * Math.min(Math.abs(sz), Math.abs(cur));
  const open = sz - close;
  // Les tailles s'additionnent en virgule flottante : fermer exactement une position ne doit pas laisser un « reste » de 1e-15
  // qui passerait pour une ouverture (garde-fous, avis de l'agent, ordre reduce-only, audit).
  if (Math.abs(open) <= 1e-9 * Math.abs(cur)) return { close: sz, open: 0 };
  return { close, open };
}

/** Prix moyen du carnet (meilleur achat et meilleure vente), ou null si un côté est vide. */
export function bookMid(book: Book): number | null {
  const bid = book.bids[0]?.px;
  const ask = book.asks[0]?.px;
  return bid !== undefined && ask !== undefined ? (bid + ask) / 2 : null;
}

/**
 * Somme de `weight(level)` sur les niveaux du côté exécuté (les ventes pour un achat) dans la bande ±band du prix moyen.
 * Les niveaux du carnet sont triés du meilleur prix au pire (achats décroissants, ventes croissantes) :
 * on s'arrête donc au premier niveau hors bande.
 */
function sumInBand(book: Book, buy: boolean, mid: number, band: number, weight: (l: { px: number; sz: number }) => number): number {
  const limit = buy ? mid * (1 + band) : mid * (1 - band);
  let total = 0;
  for (const level of buy ? book.asks : book.bids) {
    if (buy ? level.px > limit : level.px < limit) break;
    total += weight(level);
  }
  return total;
}

/** Profondeur en $ du côté exécuté (les ventes pour un achat), jusqu'à ±band du prix moyen. */
export function bookDepthUsd(book: Book, buy: boolean, mid: number, band: number): number {
  return sumInBand(book, buy, mid, band, (l) => l.px * l.sz);
}

/** Quantité en coins du côté exécuté (les ventes pour un achat), jusqu'à ±band du prix moyen. */
export function bookDepthSz(book: Book, buy: boolean, mid: number, band: number): number {
  return sumInBand(book, buy, mid, band, (l) => l.sz);
}

/** Tronque une taille vers zéro à `decimals` décimales (sans se faire piéger par 0,1 + 0,2). */
export function truncSz(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.trunc(Math.round(x * f * 1e6) / 1e6) / f + 0; // + 0 : jamais -0
}

/** Ramène chaque cible à `maxUsd` au plus ; renvoie les cryptos plafonnées. */
export function capPerCoin(targets: Map<string, Target>, marks: Record<string, number>, maxUsd: number): string[] {
  const capped: string[] = [];
  for (const t of targets.values()) {
    const px = marks[t.coin];
    if (px === undefined || !(px > 0)) continue;
    if (Math.abs(t.szi) * px > maxUsd) {
      t.szi = Math.sign(t.szi) * (Math.max(0, maxUsd) / px);
      capped.push(t.coin);
    }
  }
  return capped;
}

/**
 * Plafonne l'exposition nette (longs moins shorts, en $) à `maxNetUsd` en valeur absolue : le côté dominant est réduit
 * proportionnellement, l'autre n'est pas touché. Renvoie le facteur appliqué au côté dominant, ou null si rien n'a changé.
 */
export function capNet(targets: Map<string, Target>, marks: Record<string, number>, maxNetUsd: number): number | null {
  let long = 0;
  let short = 0;
  for (const t of targets.values()) {
    const px = marks[t.coin];
    if (px === undefined || !(px > 0)) continue;
    if (t.szi > 0) long += t.szi * px;
    else short -= t.szi * px;
  }
  const dominant = long >= short ? long : short;
  const other = long >= short ? short : long;
  if (dominant - other <= Math.max(0, maxNetUsd)) return null;
  const factor = (other + Math.max(0, maxNetUsd)) / dominant;
  const side = long >= short ? 1 : -1;
  for (const t of targets.values()) {
    const px = marks[t.coin];
    if (px === undefined || !(px > 0) || Math.sign(t.szi) !== side) continue;
    t.szi *= factor;
  }
  return factor;
}

/** Raison de mettre un trader de côté jusqu'au lendemain, ou null. */
export function sidelineReason(i: {
  startValue: number; value: number; exposure: number; maxDayDrop: number; maxLeverage: number;
  /** Gain réel du jour, s'il est connu : une valeur qui baisse par un retrait n'est pas une perte. */
  dayPnl?: number;
}): string | null {
  const drop = i.startValue > 0 ? 1 - i.value / i.startValue : 0;
  // Les deux doivent baisser : la valeur, suivie en continu, et le gain réel quand il a été relu.
  const loss = i.dayPnl === undefined ? drop : Math.min(drop, -i.dayPnl / i.startValue);
  if (i.startValue > 0 && loss >= i.maxDayDrop) {
    return `compte perps en baisse de ${Math.round(loss * 100)} % depuis le début du jour${i.dayPnl === undefined ? '' : ' (retraits exclus)'}`;
  }
  if (i.value > 0 && i.exposure / i.value > i.maxLeverage) return `levier effectif de ${dec1(i.exposure / i.value)}×`;
  return null;
}
