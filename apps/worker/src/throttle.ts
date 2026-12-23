import type { TrackerEvent } from '@copyledger/core/types';

function relativeChange(ev: TrackerEvent): number {
  const from = Math.abs(ev.prevSzi ?? 0);
  if (from === 0) return Infinity;
  return Math.abs(Math.abs(ev.newSzi ?? 0) - from) / from;
}

interface Window {
  timer: ReturnType<typeof setTimeout>;
  held: TrackerEvent[];
}

/**
 * Espace les alertes de renforcement et d'allègement : par wallet et par crypto, au
 * plus une toutes les `cooldownMs`. Les mouvements retenus pendant la période sont
 * résumés à son terme par leur mouvement net, s'il dépasse le seuil. Un mouvement
 * isolé plus petit que `minChange` n'alerte pas : il ouvre la période et attend le résumé. Ouvertures,
 * clôtures, retournements et liquidations passent tout de suite et remettent à zéro.
 */
export class AlertThrottle {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly opts: {
      cooldownMs: number;
      threshold: number;
      /** Variation relative de la position sous laquelle un mouvement isolé est retenu au lieu d'alerter. */
      minChange?: number;
      send: (ev: TrackerEvent) => void;
    },
  ) {}

  /** true : alerter maintenant ; false : retenu pour le résumé. */
  offer(ev: TrackerEvent): boolean {
    const key = `${ev.address}|${ev.coin}`;
    if (ev.type !== 'INCREASE' && ev.type !== 'DECREASE') {
      this.clear(key);
      return true;
    }
    const w = this.windows.get(key);
    if (w) {
      w.held.push(ev);
      return false;
    }
    this.open(key);
    if (relativeChange(ev) < (this.opts.minChange ?? 0)) {
      this.windows.get(key)!.held.push(ev);
      return false;
    }
    return true;
  }

  stop(): void {
    for (const key of [...this.windows.keys()]) this.clear(key);
  }

  private open(key: string): void {
    const timer = setTimeout(() => this.close(key), this.opts.cooldownMs);
    timer.unref?.();
    this.windows.set(key, { timer, held: [] });
  }

  private close(key: string): void {
    const w = this.windows.get(key);
    this.windows.delete(key);
    if (!w || w.held.length === 0) return;
    const first = w.held[0]!;
    const last = w.held[w.held.length - 1]!;
    const from = Math.abs(first.prevSzi ?? 0);
    const to = Math.abs(last.newSzi ?? 0);
    if (from === 0 || Math.abs(to - from) / from < this.opts.threshold) return;
    const pnls = w.held.map((e) => e.pnl).filter((p): p is number => p !== null);
    this.opts.send({
      ...last,
      type: to > from ? 'INCREASE' : 'DECREASE',
      prevSzi: first.prevSzi,
      pnl: pnls.length ? pnls.reduce((a, b) => a + b, 0) : null,
    });
    this.open(key);
  }

  private clear(key: string): void {
    const w = this.windows.get(key);
    if (w) clearTimeout(w.timer);
    this.windows.delete(key);
  }
}
