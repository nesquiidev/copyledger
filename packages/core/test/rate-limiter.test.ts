import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../src/hyperliquid/rate-limiter';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function track(p: Promise<void>) {
  const s = { done: false };
  p.then(() => { s.done = true; });
  return s;
}

describe('RateLimiter', () => {
  it('laisse passer la rafale puis attend le remplissage', async () => {
    const l = new RateLimiter({ weightPerMinute: 600 }); // 0,01 point/ms, rafale 100
    const first = track(l.acquire(100));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.done).toBe(true);
    const second = track(l.acquire(10));
    await vi.advanceTimersByTimeAsync(999);
    expect(second.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.done).toBe(true);
  });

  it('sert la file haute priorité avant la basse', async () => {
    const l = new RateLimiter({ weightPerMinute: 600 });
    await l.acquire(100);
    const low = track(l.acquire(10, 'low'));
    const high = track(l.acquire(10, 'high'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(high.done).toBe(true);
    expect(low.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(low.done).toBe(true);
  });

  it('penalize impose une pause', async () => {
    const l = new RateLimiter({ weightPerMinute: 600 });
    l.penalize(1000);
    const p = track(l.acquire(10));
    await vi.advanceTimersByTimeAsync(1999);
    expect(p.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.done).toBe(true);
  });

  it('une tâche haute priorité ne attend pas le minuteur d\'une tâche basse en attente', async () => {
    const l = new RateLimiter({ weightPerMinute: 600 });
    await l.acquire(100);
    const low = track(l.acquire(100, 'low')); // ~10 s d'attente
    await vi.advanceTimersByTimeAsync(0);
    const high = track(l.acquire(10, 'high'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(high.done).toBe(true);
    expect(low.done).toBe(false);
  });
});
