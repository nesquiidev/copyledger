import { describe, expect, it, vi } from 'vitest';
import { Poller } from '../src/poller';

describe('Poller', () => {
  it('interroge chaque adresse et isole les erreurs', async () => {
    const onState = vi.fn();
    const onError = vi.fn();
    const p = new Poller({
      fetchState: async (a) => { if (a === '0xbad') throw new Error('boom'); return []; },
      onState, onError, targetIntervalMs: 1000, now: () => 7,
    });
    p.setAddresses(['0xa', '0xbad', '0xb']);
    await p.runCycle();
    expect(onState.mock.calls.map((c) => c[0])).toEqual(['0xa', '0xb']);
    expect(onState).toHaveBeenCalledWith('0xa', [], 7);
    expect(onError).toHaveBeenCalledWith('0xbad', expect.any(Error));
  });

  it('ignore le résultat d’une adresse retirée pendant le cycle', async () => {
    const onState = vi.fn();
    const p: Poller = new Poller({
      fetchState: async () => { p.setAddresses([]); return []; },
      onState, onError: () => {}, targetIntervalMs: 1000,
    });
    p.setAddresses(['0xa']);
    await p.runCycle();
    expect(onState).not.toHaveBeenCalled();
  });

  it('signale un onState qui lève et poursuit, et stop() termine start()', async () => {
    const onError = vi.fn();
    let cycles = 0;
    const p: Poller = new Poller({
      fetchState: async () => [],
      onState: () => { throw new Error('state'); },
      onError: (a, e) => { onError(a, e); throw new Error('onError aussi'); },
      targetIntervalMs: 1000,
      now: () => 0,
      sleep: async () => { if (++cycles >= 3) p.stop(); },
    });
    p.setAddresses(['0xa', '0xb']);
    await p.start();
    expect(cycles).toBe(3);
    expect(onError.mock.calls.map((c) => c[0])).toEqual(['0xa', '0xb', '0xa', '0xb', '0xa', '0xb']);
  });

  it('start() est idempotent', async () => {
    const fetchState = vi.fn(async () => []);
    const p: Poller = new Poller({
      fetchState, onState: () => {}, onError: () => {}, targetIntervalMs: 1000,
      sleep: async () => { p.stop(); },
    });
    p.setAddresses(['0xa']);
    const first = p.start();
    await p.start();
    await first;
    expect(fetchState).toHaveBeenCalledTimes(1);
  });
});

describe('Poller — budget', () => {
  const make = (n: number, extra: Partial<ConstructorParameters<typeof Poller>[0]> = {}) => {
    const sleeps: number[] = [];
    const p: Poller = new Poller({
      fetchState: async () => [], onState: () => {}, onError: () => {}, targetIntervalMs: 5000, now: () => 0,
      sleep: async (ms) => { sleeps.push(ms); p.stop(); },
      ...extra,
    });
    p.setAddresses(Array.from({ length: n }, (_, i) => `0x${i}`));
    return { p, sleeps };
  };

  it('allonge le cycle pour ne pas dépasser la moitié du budget', async () => {
    // 40 × 2 pts / (0,5 × 960 pts/min) = 1/6 min = 10 s
    const { p, sleeps } = make(40, { weightPerRequest: 2, weightPerMinute: 960 });
    expect(p.cycleIntervalMs()).toBe(10_000);
    await p.start();
    expect(sleeps).toEqual([10_000]);
  });
  it('garde l’intervalle cible quand le budget le permet', () => {
    expect(make(10, { weightPerRequest: 2, weightPerMinute: 960 }).p.cycleIntervalMs()).toBe(5000);
  });
  it('sans poids fournis, l’intervalle cible s’applique', () => {
    expect(make(400).p.cycleIntervalMs()).toBe(5000);
  });
});
