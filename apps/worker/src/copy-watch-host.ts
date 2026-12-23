// Ce que l'agent de veille lit de la copie, et ce qu'il peut y faire (mettre un trader de côté).
import type { CopyConfig, GuardsConfig } from '@copyledger/core/config';
import {
  parisDay, reportedMode, summarizeAdvice, type CopiedTrader, type WatchPosition, type WatchSetting, type WatchTraderView,
} from '@copyledger/core/copy';
import { latestCopyJournal, listAdviceBetween, listCopyOrdersSince, type Db } from '@copyledger/core/db';
import { formatMoney, formatSignedMoney } from '@copyledger/core/format';
import type { MarketInfo, Metrics } from '@copyledger/core/types';
import { clock } from './copy-format';
import type { LagTracker } from './copy-lag';
import type { Sidelines } from './copy-sidelines';
import type { WatchHost } from './watch';

const HOUR = 3_600_000;

/** Accès en lecture à l'état du service, toujours lu au moment de l'appel. */
export interface CopyView {
  store: Db;
  cfg: CopyConfig;
  now: () => number;
  guards: () => GuardsConfig;
  traders: ReadonlyMap<string, CopiedTrader>;
  metrics: ReadonlyMap<string, Metrics>;
  sidelines: Sidelines;
  lag: LagTracker;
  /** Le classement est connu. */
  topKnown: () => boolean;
  /** Derniers prix lus, null avant les premiers. */
  marks: () => Record<string, number> | null;
  markets: () => Record<string, MarketInfo> | null;
  equity: (marks: Record<string, number>, markets: Record<string, MarketInfo>) => number;
  /** Facteur appliqué aux cibles par le plafond d'exposition. */
  capFactor: () => number;
  requestRebalance: () => void;
}

export class CopyWatchHost implements WatchHost {
  constructor(private readonly v: CopyView) {}

  sidelinedCount(): number {
    return Object.keys(this.v.sidelines.today()).length;
  }

  baseSettings(): Record<WatchSetting, number> {
    const g = this.v.cfg.guards;
    return { coinShare: g.coinShare, liquidityShare: g.liquidityShare, traderMaxDayDrop: g.traderMaxDayDrop, traderMaxLeverage: g.traderMaxLeverage };
  }

  /** Le journal et l'alerte sont faits par la veille elle-même. */
  sideline(address: string, reason: string): boolean {
    if (!this.v.traders.has(address) || !this.v.sidelines.sidelineByWatch(address, reason)) return false;
    this.v.requestRebalance();
    return true;
  }

  unsideline(address: string): boolean {
    if (!this.v.sidelines.unsidelineByWatch(address)) return false;
    this.v.requestRebalance();
    return true;
  }

  /** Traders copiés et non écartés que les règles fixes écarteraient si `setting` valait `value` ; 0 pour un réglage qui n'écarte personne, null si l'état est inconnu. */
  wouldSideline(setting: WatchSetting, value: number): number | null {
    if (setting !== 'traderMaxDayDrop' && setting !== 'traderMaxLeverage') return 0;
    const marks = this.v.marks();
    if (!this.v.topKnown() || !marks) return null;
    const day = parisDay(this.v.now());
    const reasons = this.v.sidelines.today();
    const g = { ...this.v.guards(), [setting]: value };
    let n = 0;
    for (const t of this.v.traders.values()) if (!reasons[t.address] && this.v.sidelines.ruleReason(t, marks, day, g)) n += 1;
    return n;
  }

  /** Traders copiés non écartés, avec ce que la veille lit ; vide tant que le classement ou les prix ne sont pas connus. */
  traders(): WatchTraderView[] {
    const marks = this.v.marks();
    if (!this.v.topKnown() || !marks) return [];
    const day = parisDay(this.v.now());
    const rows = [...this.v.traders.values()].filter((t) => !this.v.sidelines.reason(t.address));
    const own = (t: CopiedTrader) => t.positions.reduce((s, p) => s + Math.abs(p.szi) * (marks[p.coin] ?? 0), 0);
    const total = rows.reduce((s, t) => s + own(t), 0);
    return rows.map((t) => ({
      address: t.address, rank: t.rank, share: total > 0 ? own(t) / total : 0, accountValue: t.accountValue,
      // Gain réel connu : départ ramené à ce que serait la valeur sans retrait, pour que l'agent ne lise pas une perte.
      dayStartValue: this.v.sidelines.dayPnlOf(t.address, day) !== undefined ? t.accountValue - this.v.sidelines.dayPnlOf(t.address, day)!
        : this.v.sidelines.startValueOf(t.address, day),
      exposure: own(t), leverage: t.accountValue > 0 ? own(t) / t.accountValue : null,
      roi30d: this.v.metrics.get(t.address)?.roi30d ?? null,
      positions: t.positions.map((p) => ({ coin: p.coin, szi: p.szi })),
      lastFillAt: this.v.lag.lastFillOf(t.address),
    }));
  }

  /**
   * Contribution signée du trader à la copie : sa position × (équité ÷ nombre de traders ÷ valeur de son compte perps), comme
   * `computeTargets`, puis × le facteur de plafond d'exposition ; les plafonds par crypto et net sont ignorés, la mesure restant
   * une approximation de ce que ces positions auraient donné.
   */
  positionsOf(address: string): WatchPosition[] {
    const t = this.v.traders.get(address);
    const marks = this.v.marks();
    const markets = this.v.markets();
    if (!t || !marks || !markets || this.v.sidelines.reason(address) || !(t.accountValue > 0)) return [];
    const equity = this.v.equity(marks, markets);
    if (!(equity > 0)) return [];
    const scale = (equity * this.v.cfg.leverageMultiplier / this.v.cfg.traders / t.accountValue) * this.v.capFactor();
    const out: WatchPosition[] = [];
    for (const p of t.positions) {
      const px = marks[p.coin];
      if (p.szi && px !== undefined && px > 0) out.push({ coin: p.coin, sz: p.szi * scale, refPx: px });
    }
    return out;
  }

  settingsContext(): { balance: string; journal: string[] } {
    const now = this.v.now();
    const mode = reportedMode(this.v.cfg.supervisor.mode);
    const rows = listAdviceBetween(this.v.store, 0, now + 1);
    const day = summarizeAdvice(rows.filter((r) => now - r.time < 24 * HOUR), this.v.cfg.feeRate, now, mode);
    const all = summarizeAdvice(rows, this.v.cfg.feeRate, now, mode);
    const net = (b: { n: number; net: number }) => (b.n > 0 ? formatSignedMoney(b.net) : '—');
    const orders = listCopyOrdersSince(this.v.store, now - 24 * HOUR);
    const balance = [
      `Avis du superviseur d'ordres sur 24 h : ${day.count} (${day.byDecision.copier} copier · ${day.byDecision['réduire']} réduire · ${day.byDecision.ignorer} ignorer).`,
      `Bilan cumulé des vetos : ${net(all.h1)} à 1 h, ${net(all.h24)} à 24 h.`,
      `${orders.length} ordres passés sur 24 h, frais ${formatMoney(orders.reduce((s, o) => s + o.fee, 0))}.`,
    ].join('\n');
    return { balance, journal: latestCopyJournal(this.v.store, 40).map((e) => `${clock(e.time)} ${e.message}`) };
  }
}
