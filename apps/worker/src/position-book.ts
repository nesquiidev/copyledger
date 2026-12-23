import type { Position } from '@copyledger/core/types';
import type { Aggregator } from './diff';

export class PositionBook {
  private readonly states = new Map<string, Map<string, Position>>();

  constructor(
    private readonly agg: Aggregator,
    private readonly persist: (address: string, positions: Position[], now: number) => void,
  ) {}

  has(address: string): boolean {
    return this.states.has(address);
  }

  forget(address: string): void {
    this.states.delete(address);
    this.agg.forget(address);
  }

  update(address: string, positions: Position[], now: number): void {
    const next = new Map(positions.map((p) => [p.coin, p]));
    const prev = this.states.get(address);
    this.states.set(address, next);
    if (prev) this.pushDiffs(address, prev, next, now);
    this.persist(address, positions, now);
  }

  private pushDiffs(address: string, prev: Map<string, Position>, next: Map<string, Position>, now: number): void {
    for (const coin of new Set([...prev.keys(), ...next.keys()])) {
      const before = prev.get(coin) ?? null;
      const after = next.get(coin) ?? null;
      if ((before?.szi ?? 0) === (after?.szi ?? 0)) continue;
      this.agg.push(address, coin, before, after, now);
    }
  }
}
