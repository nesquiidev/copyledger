import type { Position } from '@copyledger/core/types';

const POLLING_BUDGET_SHARE = 0.5;

export interface PollerDeps {
  fetchState: (address: string) => Promise<Position[]>;
  onState: (address: string, positions: Position[], now: number) => void;
  onError: (address: string, err: unknown) => void;
  targetIntervalMs: number;
  /** Poids d'une lecture d'état (points API), pour borner la part du budget. */
  weightPerRequest?: number;
  /** Budget API du worker (points/min). Le polling en utilise au plus la moitié. */
  weightPerMinute?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class Poller {
  private addresses: string[] = [];
  private running = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: PollerDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
  }

  /**
   * Durée d'un cycle : l'intervalle cible, allongé si besoin pour que le
   * polling consomme au plus la moitié du budget (le reste pour la découverte
   * et les relectures WebSocket).
   */
  cycleIntervalMs(): number {
    const { targetIntervalMs, weightPerRequest, weightPerMinute } = this.deps;
    if (!weightPerRequest || !weightPerMinute) return targetIntervalMs;
    const budgetMs = ((this.addresses.length * weightPerRequest) / (POLLING_BUDGET_SHARE * weightPerMinute)) * 60_000;
    return Math.max(targetIntervalMs, Math.ceil(budgetMs));
  }

  setAddresses(list: string[]): void {
    this.addresses = [...list];
  }

  private report(address: string, err: unknown): void {
    try {
      this.deps.onError(address, err);
    } catch {
      // un onError défaillant ne doit pas arrêter le suivi
    }
  }

  async runCycle(): Promise<void> {
    for (const address of [...this.addresses]) {
      let positions: Position[];
      try {
        positions = await this.deps.fetchState(address);
      } catch (err) {
        this.report(address, err);
        continue;
      }
      if (!this.addresses.includes(address)) continue;
      try {
        this.deps.onState(address, positions, this.now());
      } catch (err) {
        this.report(address, err);
      }
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (this.running) {
      const t0 = this.now();
      try {
        await this.runCycle();
      } catch {
        // la boucle doit survivre à toute erreur inattendue
      }
      const wait = this.addresses.length === 0 ? 1000 : this.cycleIntervalMs() - (this.now() - t0);
      if (wait > 0) await this.sleep(wait);
    }
  }

  stop(): void {
    this.running = false;
  }
}
