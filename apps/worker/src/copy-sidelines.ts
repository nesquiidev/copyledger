// Traders mis de côté jusqu'à demain : perte du jour, levier excessif, ou décision de l'agent de veille.
import type { GuardsConfig } from '@copyledger/core/config';
import { parisDay, sidelineReason, type CopiedTrader } from '@copyledger/core/copy';
import { setCopyMeta } from '@copyledger/core/db';
import { shortAddr } from '@copyledger/core/format';
import { readMeta, type CopyContext } from './copy-context';
import { parisDayBounds } from './copy-format';

/** Gain du jour d'un trader dont la valeur baisse : relu toutes les 5 min, gardé 30 min au plus si la lecture échoue. */
const DAY_PNL_TTL_MS = 5 * 60_000;
const DAY_PNL_MAX_AGE_MS = 30 * 60_000;

export class Sidelines {
  private sidelined: { day: string; reasons: Record<string, string> };
  private traderStart: { day: string; values: Record<string, number>; times?: Record<string, number> };
  /** Gain réel du jour par trader, lu seulement quand sa valeur baisse assez pour l'écarter. */
  private dayPnl: { day: string; values: Record<string, { at: number; pnl: number }> } = { day: '', values: {} };

  constructor(
    private readonly ctx: CopyContext,
    /** Garde-fous en vigueur, surcharges de la veille comprises. */
    private readonly guards: () => GuardsConfig,
    /** Gain réel d'un trader depuis `since` ; absent : la perte du jour est lue sur la valeur brute. */
    private readonly fetchDayPnl?: (address: string, since: number) => Promise<number | null>,
  ) {
    this.sidelined = readMeta(ctx.store, 'sidelined', { day: '', reasons: {} }, 'reasons');
    this.traderStart = readMeta(ctx.store, 'traderDayStart', { day: '', values: {} }, 'values');
  }

  /** Motif de la dernière mise de côté enregistrée (elle n'est levée qu'au premier rééquilibrage du lendemain). */
  reason(address: string): string | null {
    return this.sidelined.reasons[address] ?? null;
  }

  /** Mises de côté d'aujourd'hui, par adresse. */
  today(): Record<string, string> {
    return this.sidelined.day === parisDay(this.ctx.now()) ? this.sidelined.reasons : {};
  }

  /** Valeur du trader au début du jour (premier relevé), si elle est connue. */
  startValueOf(address: string, day: string): number | null {
    return this.traderStart.day === day ? (this.traderStart.values[address] ?? null) : null;
  }

  /** Valeur relevée : la première du jour sert de départ à la perte du jour. */
  noteValue(address: string, accountValue: number): void {
    const day = parisDay(this.ctx.now());
    if (this.traderStart.day !== day) this.traderStart = { day, values: {}, times: {} };
    if (this.traderStart.values[address] === undefined) {
      (this.traderStart.times ??= {})[address] = this.ctx.now();
      this.traderStart.values[address] = accountValue;
      setCopyMeta(this.ctx.store, 'traderDayStart', JSON.stringify(this.traderStart));
    }
  }

  /** Traders copiés, moins ceux mis de côté jusqu'à demain (perte du jour ou levier excessif). */
  active(traders: Iterable<CopiedTrader>, marks: Record<string, number>, onExiting: (t: CopiedTrader) => void): CopiedTrader[] {
    const day = parisDay(this.ctx.now());
    if (this.sidelined.day !== day) this.sidelined = { day, reasons: {} };
    const g = this.guards();
    const out: CopiedTrader[] = [];
    for (const t of traders) {
      if (!this.sidelined.reasons[t.address]) {
        const reason = this.ruleReason(t, marks, day, g);
        if (reason) {
          this.sidelined.reasons[t.address] = reason;
          setCopyMeta(this.ctx.store, 'sidelined', JSON.stringify(this.sidelined));
          this.ctx.journal('garde-fou', `#${t.rank} ${shortAddr(t.address)} mis de côté jusqu'à demain : ${reason} ; ses copies sont soldées`);
          if (t.exitCaps) {
            // Un trader déjà sorti du top 10 ne revient pas le lendemain avec ses anciens plafonds : sa sortie douce s'arrête ici.
            onExiting(t);
            continue;
          }
        }
      }
      if (!this.sidelined.reasons[t.address]) out.push(t);
    }
    return out;
  }

  /** Règle fixe de mise de côté (perte du jour, levier) appliquée à un trader avec les garde-fous `g`. */
  ruleReason(t: CopiedTrader, marks: Record<string, number>, day: string, g: GuardsConfig): string | null {
    const exposure = t.positions.reduce((s, p) => s + Math.abs(p.szi) * (marks[p.coin] ?? 0), 0);
    const dayPnl = this.dayPnlOf(t.address, day);
    const startValue = this.traderStart.day === day ? (this.traderStart.values[t.address] ?? 0) : 0;
    return sidelineReason({
      startValue, value: t.accountValue, exposure, maxDayDrop: g.traderMaxDayDrop, maxLeverage: g.traderMaxLeverage, dayPnl,
    });
  }

  dayPnlOf(address: string, day: string): number | undefined {
    return this.dayPnl.day === day ? this.dayPnl.values[address]?.pnl : undefined;
  }

  /**
   * Avant d'écarter un trader dont la valeur baisse : relit son gain réel du jour. Un retrait, ou un passage vers le spot sur un
   * compte unifié, fait baisser cette valeur sans être une perte. Gain illisible : le garde-fou s'applique sur la valeur brute.
   */
  async refreshDayPnl(traders: CopiedTrader[]): Promise<void> {
    if (!this.fetchDayPnl) return;
    const now = this.ctx.now();
    const day = parisDay(now);
    if (this.dayPnl.day !== day) this.dayPnl = { day, values: {} };
    if (this.traderStart.day !== day) return;
    const g = this.guards();
    for (const t of traders) {
      if (this.sidelined.day === day && this.sidelined.reasons[t.address]) continue;
      const drop = sidelineReason({
        startValue: this.traderStart.values[t.address] ?? 0, value: t.accountValue, exposure: 0,
        maxDayDrop: g.traderMaxDayDrop, maxLeverage: g.traderMaxLeverage,
      });
      const known = this.dayPnl.values[t.address];
      if (!drop || (known && now - known.at < DAY_PNL_TTL_MS)) continue;
      let pnl: number | null = null;
      try {
        pnl = await this.fetchDayPnl(t.address, this.traderStart.times?.[t.address] ?? parisDayBounds(day)[0]);
      } catch (err) {
        this.ctx.log(`copie : gain du jour de ${shortAddr(t.address)} illisible (${(err as Error).message})`);
      }
      if (pnl !== null) this.dayPnl.values[t.address] = { at: now, pnl };
      else if (known && now - known.at > DAY_PNL_MAX_AGE_MS) delete this.dayPnl.values[t.address];
    }
  }

  /** Le journal et l'alerte sont faits par la veille elle-même. */
  sidelineByWatch(address: string, reason: string): boolean {
    const day = parisDay(this.ctx.now());
    if (this.sidelined.day !== day) this.sidelined = { day, reasons: {} };
    if (this.sidelined.reasons[address]) return false;
    this.sidelined.reasons[address] = `agent de veille : ${reason}`;
    setCopyMeta(this.ctx.store, 'sidelined', JSON.stringify(this.sidelined));
    return true;
  }

  /** Ne lève que les mises de côté de la veille, jamais celles des règles fixes. */
  unsidelineByWatch(address: string): boolean {
    if (this.sidelined.day !== parisDay(this.ctx.now())) return false;
    if (!this.sidelined.reasons[address]?.startsWith('agent de veille')) return false;
    delete this.sidelined.reasons[address];
    setCopyMeta(this.ctx.store, 'sidelined', JSON.stringify(this.sidelined));
    return true;
  }
}
