// Retard de la copie : temps écoulé entre le fill d'un trader et notre ordre.
import type { PlannedOrder } from '@copyledger/core/copy';

const LAG_WINDOW_MS = 5 * 60_000;

export class LagTracker {
  /** Dernier fill vu par `${adresse}|${crypto}`, pour mesurer notre retard. */
  private readonly lastFill = new Map<string, number>();
  /**
   * `adresse|crypto` qui a vraiment bougé depuis le dernier ordre sur cette crypto : seuls ces mouvements sont du retard de
   * copie. Voir `noteMove` pour ce qui compte comme un vrai mouvement.
   */
  private readonly moved = new Set<string>();
  /** Taille de la position du trader (`adresse|crypto`) au dernier ordre sur cette crypto, posée à son premier changement depuis. */
  private readonly moveAnchor = new Map<string, number>();

  constructor(private readonly rebalanceBand: number) {}

  noteFill(address: string, coin: string, time: number): void {
    this.lastFill.set(`${address}|${coin}`, time);
  }

  /**
   * Marque `adresse|crypto` comme vrai mouvement du trader, pour la mesure du retard seulement (la copie n'en dépend pas).
   * Est un vrai mouvement : une ouverture, une fermeture complète ou un retournement (signe de la taille qui change), ou un
   * écart net, depuis la taille au dernier ordre sur la crypto, d'au moins `rebalanceBand` × la taille actuelle. C'est le
   * critère de `planOrders` (écart ≥ bande × |cible|, la cible étant proportionnelle à la taille du trader) : un mouvement
   * plus petit ne fait pas partir d'ordre à lui seul, et l'ordre qui finit par partir (cumul sous la bande, dérive de prix
   * ou d'équité) n'est pas une réponse à un fill. Le marquage reste acquis jusqu'à l'ordre suivant sur la crypto.
   */
  noteMove(key: string, before: number, after: number): void {
    if (before === after) return;
    if (!this.moveAnchor.has(key)) this.moveAnchor.set(key, before);
    const anchor = this.moveAnchor.get(key)!;
    if (Math.sign(before) !== Math.sign(after) || Math.abs(after - anchor) >= this.rebalanceBand * Math.abs(after)) {
      this.moved.add(key);
    }
  }

  lastFillOf(address: string): number | null {
    let last: number | null = null;
    for (const [key, time] of this.lastFill) if (key.startsWith(`${address}|`) && (last === null || time > last)) last = time;
    return last;
  }

  /**
   * Retard entre le dernier fill d'un trader qui a vraiment bougé sur cette crypto et notre ordre. Un ordre de simple dérive
   * (cible déplacée sans mouvement du trader) n'a pas de retard et laisse le fill en attente.
   */
  lagFor(o: PlannedOrder, now: number): number | null {
    const suffix = `|${o.coin}`;
    const keys = (o.contributors.length > 0
      ? o.contributors.map((c) => `${c.address}${suffix}`)
      : [...this.lastFill.keys()].filter((k) => k.endsWith(suffix))
    ).filter((k) => this.moved.has(k));
    let latest: number | null = null;
    for (const key of keys) {
      const t = this.lastFill.get(key);
      if (t === undefined || now - t > LAG_WINDOW_MS) continue;
      latest = Math.max(latest ?? -Infinity, t);
    }
    // Un ordre sur cette crypto solde les mouvements en attente et consomme leurs fills, pour ne pas mesurer un retard périmé.
    for (const key of keys) this.lastFill.delete(key);
    for (const key of [...this.moved]) if (key.endsWith(suffix)) this.moved.delete(key);
    for (const key of [...this.moveAnchor.keys()]) if (key.endsWith(suffix)) this.moveAnchor.delete(key);
    return latest === null ? null : Math.max(0, now - latest);
  }
}
