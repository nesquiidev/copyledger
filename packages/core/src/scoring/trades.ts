import type { Fill, Trade } from '../types';

const FLAT = 1e-8;
const isFlat = (x: number) => Math.abs(x) < FLAT;

export function isPerpCoin(coin: string): boolean {
  return !coin.startsWith('@') && !coin.includes(':') && !coin.includes('/');
}

/** Part d'une position, avec son heure d'ouverture (null : ouverte avant l'historique). */
interface Lot { time: number | null; sz: number }

interface Pending {
  trade: Trade;
  knownSz: number; // taille fermée dont l'heure d'ouverture est connue
  knownTime: number; // somme pondérée des heures d'ouverture connues
}

/**
 * Un trade = un ordre qui allège ou ferme une position (perp uniquement).
 * PnL réalisé net des frais de la part fermée ; durée de détention estimée en
 * premier entré, premier sorti ; peakNotional = taille de la position au début de l'ordre.
 */
export function reconstructTrades(fills: Fill[]): Trade[] {
  const sorted = fills.filter((f) => isPerpCoin(f.coin)).sort((a, b) => a.time - b.time);
  const lots = new Map<string, Lot[]>();
  const pending = new Map<string, Pending>();
  let seq = 0;

  for (const f of sorted) {
    const start = f.startPosition;
    const end = start + (f.side === 'B' ? f.sz : -f.sz);
    let book = lots.get(f.coin) ?? [];
    // Historique incomplet (premier fill vu, fill manquant) : on repart de la position annoncée.
    const held = book.reduce((s, l) => s + l.sz, 0);
    if (Math.abs(held - Math.abs(start)) > FLAT * Math.max(1, Math.abs(start))) {
      book = isFlat(start) ? [] : [{ time: null, sz: Math.abs(start) }];
    }
    lots.set(f.coin, book);

    const flipped = !isFlat(start) && !isFlat(end) && Math.sign(start) !== Math.sign(end);
    const reducing = !isFlat(start) && (flipped || Math.abs(end) < Math.abs(start));
    const closedSz = !reducing ? 0 : flipped ? Math.abs(start) : Math.abs(start) - Math.abs(end);

    if (closedSz > 0) {
      const key = `${f.coin}|${f.oid ?? `#${seq++}`}`;
      let p = pending.get(key);
      if (!p) {
        p = {
          trade: {
            coin: f.coin,
            side: start > 0 ? 'LONG' : 'SHORT',
            openTime: null,
            closeTime: f.time,
            pnl: 0,
            peakNotional: Math.abs(start) * f.px,
          },
          knownSz: 0,
          knownTime: 0,
        };
        pending.set(key, p);
      }
      const fee = f.feeToken === 'USDC' ? f.fee * (closedSz / f.sz) : 0;
      p.trade.pnl += f.closedPnl - fee;
      p.trade.closeTime = f.time;
      let left = closedSz;
      while (left > FLAT && book.length) {
        const lot = book[0]!;
        const take = Math.min(lot.sz, left);
        if (lot.time !== null) {
          p.knownSz += take;
          p.knownTime += take * lot.time;
        }
        lot.sz -= take;
        left -= take;
        if (lot.sz <= FLAT) book.shift();
      }
      p.trade.openTime = p.knownSz > 0 ? p.knownTime / p.knownSz : null;
    }

    const openedSz = flipped ? Math.abs(end) : Math.max(0, Math.abs(end) - Math.abs(start));
    if (openedSz > FLAT) book.push({ time: f.time, sz: openedSz });
  }
  return [...pending.values()].map((p) => p.trade).sort((a, b) => a.closeTime - b.closeTime);
}

/**
 * Durée moyenne de détention par la loi de Little : notionnel détenu intégré dans le
 * temps ÷ notionnel fermé, toutes cryptos confondues. Contrairement au premier
 * entré, premier sorti, elle tient compte des positions ouvertes avant l'historique.
 */
export function estimateHoldMinutes(fills: Fill[]): number {
  const sorted = fills.filter((f) => isPerpCoin(f.coin)).sort((a, b) => a.time - b.time);
  if (!sorted.length) return 0;
  const windowEnd = sorted[sorted.length - 1]!.time;
  const last = new Map<string, { time: number; notional: number }>();
  let heldTime = 0; // notionnel × ms
  let closed = 0; // notionnel fermé
  for (const f of sorted) {
    const start = f.startPosition;
    const end = start + (f.side === 'B' ? f.sz : -f.sz);
    const prev = last.get(f.coin);
    if (prev) heldTime += prev.notional * (f.time - prev.time);
    const flipped = !isFlat(start) && !isFlat(end) && Math.sign(start) !== Math.sign(end);
    const closedSz = isFlat(start) ? 0 : flipped ? Math.abs(start) : Math.max(0, Math.abs(start) - Math.abs(end));
    closed += closedSz * f.px;
    last.set(f.coin, { time: f.time, notional: Math.abs(end) * f.px });
  }
  for (const p of last.values()) heldTime += p.notional * (windowEnd - p.time);
  return closed > 0 ? heldTime / closed / 60_000 : 0;
}
