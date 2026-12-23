import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Position } from '@copyledger/core/types';
import { Refresher } from '../src/refresher';

const deferred = () => {
  let resolve!: (p: Position[]) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Position[]>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('Refresher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('coalesce les demandes dans la fenêtre de debounce', async () => {
    const fetchState = vi.fn(async () => []);
    const r = new Refresher({ fetchState, apply: vi.fn(), isTracked: () => true, onError: vi.fn() });
    r.schedule('0xa'); r.schedule('0xa'); r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchState).toHaveBeenCalledTimes(1);
  });

  it('une demande pendant un fetch déclenche une seule relance, jamais en parallèle', async () => {
    const d = [deferred(), deferred()];
    let calls = 0; let active = 0; let maxActive = 0;
    const fetchState = vi.fn(() => {
      active++; maxActive = Math.max(maxActive, active);
      const p = d[calls++]!.promise;
      return p.finally(() => { active--; });
    });
    const applied: string[] = [];
    const r = new Refresher({
      fetchState, isTracked: () => true, onError: vi.fn(),
      apply: (_a, _p, now) => applied.push(`t${now}`), now: () => applied.length,
    });
    r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(300);
    r.schedule('0xa'); r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchState).toHaveBeenCalledTimes(1);
    d[0]!.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchState).toHaveBeenCalledTimes(2);
    d[1]!.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual(['t0', 't1']);
    expect(maxActive).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('écarte le résultat d’une adresse qui n’est plus suivie', async () => {
    const d = deferred();
    let tracked = true;
    const apply = vi.fn();
    const r = new Refresher({ fetchState: () => d.promise, apply, isTracked: () => tracked, onError: vi.fn() });
    r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(300);
    tracked = false;
    d.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).not.toHaveBeenCalled();
  });

  it('signale une erreur puis continue de fonctionner', async () => {
    const onError = vi.fn();
    const apply = vi.fn();
    let n = 0;
    const fetchState = vi.fn(async () => { if (n++ === 0) throw new Error('boom'); return []; });
    const r = new Refresher({ fetchState, apply, isTracked: () => true, onError });
    r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(300);
    expect(onError).toHaveBeenCalledWith('0xa', expect.any(Error));
    r.schedule('0xa');
    await vi.advanceTimersByTimeAsync(300);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
