import type { Position, Side, TrackerEvent } from '@copyledger/core/types';

const FLAT = 1e-8;
const isFlat = (x: number) => Math.abs(x) < FLAT;
const sideOf = (szi: number): Side => (szi > 0 ? 'LONG' : 'SHORT');
const LIQUIDATION_MEMORY_MS = 60_000;

/**
 * Compare la position de référence (`before`) à l'état courant (`after`).
 * `pnlRef` est la position observée la plus récente du même sens que `before` :
 * son PnL latent par unité sert à estimer le PnL réalisé (défaut : `before`).
 */
export function diffPosition(
  address: string,
  coin: string,
  before: Position | null,
  after: Position | null,
  threshold: number,
  time: number,
  pnlRef: Position | null = before,
): TrackerEvent | null {
  const b = before?.szi ?? 0;
  const a = after?.szi ?? 0;
  if (isFlat(b) && isFlat(a)) return null;
  const base = { address, coin, prevSzi: b, newSzi: a, time };
  const ref = pnlRef && !isFlat(pnlRef.szi) ? pnlRef : before;
  const realized = (closedSz: number) =>
    ref && !isFlat(ref.szi) ? (ref.unrealizedPnl / Math.abs(ref.szi)) * closedSz : 0;

  if (isFlat(b)) {
    return { ...base, type: 'OPEN', side: sideOf(a), sizeUsd: after!.positionValue,
      leverage: after!.leverage, entryPx: after!.entryPx, pnl: null };
  }
  if (isFlat(a)) {
    return { ...base, type: 'CLOSE', side: sideOf(b), sizeUsd: before!.positionValue,
      leverage: before!.leverage, entryPx: before!.entryPx, pnl: realized(Math.abs(b)) };
  }
  if (Math.sign(a) !== Math.sign(b)) {
    return { ...base, type: 'FLIP', side: sideOf(a), sizeUsd: after!.positionValue,
      leverage: after!.leverage, entryPx: after!.entryPx, pnl: realized(Math.abs(b)) };
  }
  const change = (Math.abs(a) - Math.abs(b)) / Math.abs(b);
  if (Math.abs(change) < threshold) return null;
  return {
    ...base,
    type: change > 0 ? 'INCREASE' : 'DECREASE',
    side: sideOf(a),
    sizeUsd: after!.positionValue,
    leverage: after!.leverage,
    entryPx: after!.entryPx,
    pnl: change < 0 ? realized(Math.abs(b) - Math.abs(a)) : null,
  };
}

interface Pending {
  address: string;
  coin: string;
  after: Position | null;
  /** Dernière position observée du même sens que la référence (estimation du PnL). */
  pnlRef: Position | null;
  firstAt: number;
}

const keyOf = (address: string, coin: string) => `${address}|${coin}`;
const sameSide = (x: Position | null, ref: Position | null) =>
  x !== null && ref !== null && !isFlat(x.szi) && !isFlat(ref.szi) && Math.sign(x.szi) === Math.sign(ref.szi);

/**
 * Regroupe les changements par (wallet, coin). La comparaison se fait toujours
 * avec le dernier état *signalé* (la référence), qui n'avance que lorsqu'un
 * événement est émis : des tranches successives sous le seuil finissent donc
 * par se cumuler. La fenêtre ne sert qu'à temporiser.
 */
export class Aggregator {
  private readonly pending = new Map<string, Pending>();
  private readonly reported = new Map<string, Position | null>();
  private readonly liquidations = new Map<string, number>();

  constructor(private readonly windowMs: number, private readonly threshold: number) {}

  push(address: string, coin: string, before: Position | null, after: Position | null, now: number): void {
    const k = keyOf(address, coin);
    if (!this.reported.has(k)) this.reported.set(k, before);
    const ref = this.reported.get(k) ?? null;
    const cur = this.pending.get(k) ?? { address, coin, after, pnlRef: null, firstAt: now };
    cur.after = after;
    for (const x of [before, after]) if (sameSide(x, ref)) cur.pnlRef = x;
    this.pending.set(k, cur);
  }

  markLiquidation(address: string, coin: string, now: number): void {
    this.liquidations.set(keyOf(address, coin), now);
  }

  /** Oublie tout ce qui concerne un wallet (référence, attente, liquidations). */
  forget(address: string): void {
    const prefix = `${address}|`;
    for (const m of [this.pending, this.reported, this.liquidations]) {
      for (const k of m.keys()) if (k.startsWith(prefix)) m.delete(k);
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }

  flush(now: number, force = false): TrackerEvent[] {
    const out: TrackerEvent[] = [];
    for (const [k, p] of this.pending) {
      if (!force && now - p.firstAt < this.windowMs) continue;
      this.pending.delete(k);
      const ref = this.reported.get(k) ?? null;
      const ev = diffPosition(p.address, p.coin, ref, p.after, this.threshold, now, p.pnlRef);
      if (ev) this.reported.set(k, p.after);
      if (isFlat(this.reported.get(k)?.szi ?? 0)) this.reported.delete(k);
      if (!ev) continue;
      const liqAt = this.liquidations.get(k);
      if (liqAt !== undefined && (ev.type === 'CLOSE' || ev.type === 'DECREASE')) {
        ev.type = 'LIQUIDATION';
        this.liquidations.delete(k);
      }
      out.push(ev);
    }
    for (const [k, t] of this.liquidations) {
      if (now - t > LIQUIDATION_MEMORY_MS) this.liquidations.delete(k);
    }
    return out;
  }

  /** Émet tout ce qui est en attente, fenêtre écoulée ou non (arrêt du worker). */
  drain(now: number): TrackerEvent[] {
    return this.flush(now, true);
  }
}
