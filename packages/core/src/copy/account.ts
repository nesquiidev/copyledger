import type { MarketInfo } from '../types';
import type { CopyPosition, CopyState, Valuation } from './types';

const DAY_FORMAT = new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** Jour calendaire à Paris, au format AAAA-MM-JJ. */
export function parisDay(time: number): string {
  return DAY_FORMAT.format(time);
}

export function initialCopyState(startingCapital: number): CopyState {
  return { balance: startingCapital, positions: [], today: null, previousDay: null };
}

const markOf = (p: CopyPosition, marks: Record<string, number>) => {
  const m = marks[p.coin];
  return m !== undefined && Number.isFinite(m) && m > 0 ? m : p.entryPx;
};
const leverageOf = (coin: string, markets: Record<string, MarketInfo>) => Math.max(1, markets[coin]?.maxLeverage ?? 1);

/** Compte de copie en marge cross, positions nettes par crypto. */
export class CopyAccount {
  private s: CopyState;

  constructor(state: CopyState) {
    this.s = structuredClone(state);
  }

  state(): CopyState {
    return structuredClone(this.s);
  }

  position(coin: string): CopyPosition | undefined {
    return this.s.positions.find((p) => p.coin === coin);
  }

  /** Exécution : met à jour la position et le solde ; renvoie le P&L réalisé hors frais. */
  applyFill(coin: string, sz: number, px: number, fee: number, now: number): number {
    this.s.balance -= fee;
    const pos = this.position(coin);
    if (!pos) {
      this.s.positions.push({ coin, szi: sz, entryPx: px, openedAt: now, funding: 0 });
      return 0;
    }
    const s = pos.szi;
    if (Math.sign(s) === Math.sign(sz)) {
      pos.entryPx = (Math.abs(s) * pos.entryPx + Math.abs(sz) * px) / (Math.abs(s) + Math.abs(sz));
      pos.szi = s + sz;
      return 0;
    }
    const closed = Math.min(Math.abs(sz), Math.abs(s));
    const realized = closed * (px - pos.entryPx) * Math.sign(s);
    this.s.balance += realized;
    const rest = s + sz;
    if (Math.abs(rest) <= 1e-12 * Math.max(1, Math.abs(s))) {
      this.s.positions = this.s.positions.filter((p) => p !== pos);
    } else if (Math.sign(rest) !== Math.sign(s)) {
      Object.assign(pos, { szi: rest, entryPx: px, openedAt: now, funding: 0 });
    } else {
      pos.szi = rest;
    }
    return realized;
  }

  /** Funding : `payment` > 0 reçu, < 0 payé. */
  applyFunding(coin: string, payment: number): void {
    const pos = this.position(coin);
    if (!pos) return;
    pos.funding += payment;
    this.s.balance += payment;
  }

  valuation(marks: Record<string, number>, markets: Record<string, MarketInfo>): Valuation {
    let unrealized = 0;
    let long = 0;
    let short = 0;
    let margin = 0;
    for (const p of this.s.positions) {
      const mark = markOf(p, marks);
      unrealized += p.szi * (mark - p.entryPx);
      const value = Math.abs(p.szi) * mark;
      if (p.szi > 0) long += value;
      else short += value;
      margin += value / leverageOf(p.coin, markets);
    }
    return {
      equity: this.s.balance + unrealized, balance: this.s.balance, unrealized,
      exposure: long + short, long, short, margin, maintenance: margin / 2,
    };
  }

  /** Prix où l'équité tomberait sous le maintien, les autres positions restant à leur prix. */
  liquidationPx(coin: string, marks: Record<string, number>, markets: Record<string, MarketInfo>): number | null {
    const pos = this.position(coin);
    if (!pos) return null;
    const v = this.valuation(marks, markets);
    const mark = markOf(pos, marks);
    const m = 1 / (2 * leverageOf(coin, markets));
    const others = v.maintenance - Math.abs(pos.szi) * mark * m;
    const px = (others - v.equity + pos.szi * mark) / (pos.szi - Math.abs(pos.szi) * m);
    return Number.isFinite(px) && px > 0 ? px : null;
  }

  /** Bascule de jour (heure de Paris) ; renvoie true si un nouveau jour a commencé. */
  rollDay(equity: number, now: number): boolean {
    const day = parisDay(now);
    if (this.s.today?.day === day) return false;
    if (this.s.today) this.s.previousDay = { ...this.s.today, endEquity: equity };
    this.s.today = { day, startEquity: equity };
    return true;
  }
}
