import type { Position } from '@copyledger/core/types';

export interface RefresherDeps {
  fetchState: (address: string) => Promise<Position[]>;
  apply: (address: string, positions: Position[], now: number) => void;
  isTracked: (address: string) => boolean;
  onError: (address: string, err: unknown) => void;
  debounceMs?: number;
  now?: () => number;
}

export class Refresher {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly debounceMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: RefresherDeps) {
    this.debounceMs = deps.debounceMs ?? 300;
    this.now = deps.now ?? Date.now;
  }

  schedule(address: string): void {
    if (this.inFlight.has(address)) {
      this.dirty.add(address);
      return;
    }
    if (this.timers.has(address)) return;
    this.timers.set(address, setTimeout(() => {
      this.timers.delete(address);
      void this.run(address);
    }, this.debounceMs));
  }

  private async run(address: string): Promise<void> {
    this.inFlight.add(address);
    try {
      const positions = await this.deps.fetchState(address);
      if (this.deps.isTracked(address)) this.deps.apply(address, positions, this.now());
    } catch (err) {
      try {
        this.deps.onError(address, err);
      } catch {
        // l'erreur du rapport ne doit pas bloquer le suivi
      }
    } finally {
      this.inFlight.delete(address);
      if (this.dirty.delete(address)) void this.run(address);
    }
  }
}
