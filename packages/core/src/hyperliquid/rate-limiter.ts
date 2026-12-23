import type { Priority } from '../types';

interface Job { weight: number; resolve: () => void }

export class RateLimiter {
  private readonly ratePerMs: number;
  private readonly capacity: number;
  private readonly now: () => number;
  private tokens: number;
  private last: number;
  private readonly high: Job[] = [];
  private readonly low: Job[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { weightPerMinute: number; now?: () => number }) {
    this.ratePerMs = opts.weightPerMinute / 60_000;
    this.capacity = opts.weightPerMinute / 6;
    this.now = opts.now ?? Date.now;
    this.tokens = this.capacity;
    this.last = this.now();
  }

  acquire(weight: number, priority: Priority = 'high'): Promise<void> {
    return new Promise((resolve) => {
      const queue = priority === 'high' ? this.high : this.low;
      const preempts = priority === 'high' && queue.length === 0 && this.timer !== null;
      queue.push({ weight: Math.min(weight, this.capacity), resolve });
      if (preempts) {
        clearTimeout(this.timer!);
        this.timer = null;
      }
      this.pump();
    });
  }

  penalize(ms: number): void {
    this.refill();
    this.tokens = Math.min(this.tokens, 0) - ms * this.ratePerMs;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pump();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * this.ratePerMs);
    this.last = t;
  }

  private pump(): void {
    if (this.timer) return;
    this.refill();
    for (;;) {
      const queue = this.high.length > 0 ? this.high : this.low;
      const job = queue[0];
      if (!job) return;
      if (this.tokens >= job.weight - 1e-9) {
        this.tokens -= job.weight;
        queue.shift();
        job.resolve();
        continue;
      }
      const wait = Math.ceil((job.weight - this.tokens) / this.ratePerMs);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, wait);
      return;
    }
  }
}
