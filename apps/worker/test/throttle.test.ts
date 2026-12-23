import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackerEvent } from '@copyledger/core/types';
import { AlertThrottle } from '../src/throttle';

const MIN = 60_000;
const ev = (type: TrackerEvent['type'], prevSzi: number, newSzi: number, time: number, pnl: number | null = null): TrackerEvent => ({
  type, address: '0xa', coin: 'BTC', side: newSzi >= 0 ? 'LONG' : 'SHORT', sizeUsd: Math.abs(newSzi) * 100,
  prevSzi, newSzi, leverage: 5, entryPx: 100, pnl, time,
});

describe('AlertThrottle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const sent: TrackerEvent[] = [];
    const t = new AlertThrottle({ cooldownMs: 15 * MIN, threshold: 0.1, send: (e) => sent.push(e) });
    return { sent, t };
  };

  it('laisse passer le premier renforcement, retient les suivants puis envoie le mouvement net', () => {
    const { sent, t } = setup();
    expect(t.offer(ev('INCREASE', 10, 12, 0))).toBe(true);
    expect(t.offer(ev('INCREASE', 12, 14, 1 * MIN))).toBe(false);
    expect(t.offer(ev('INCREASE', 14, 16, 2 * MIN))).toBe(false);
    vi.advanceTimersByTime(15 * MIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'INCREASE', prevSzi: 12, newSzi: 16, sizeUsd: 1600 });
  });

  it('additionne le PnL réalisé et choisit le sens net', () => {
    const { sent, t } = setup();
    t.offer(ev('DECREASE', 20, 18, 0, 5));
    t.offer(ev('DECREASE', 18, 15, MIN, 7));
    t.offer(ev('INCREASE', 15, 16, 2 * MIN));
    vi.advanceTimersByTime(15 * MIN);
    expect(sent[0]).toMatchObject({ type: 'DECREASE', prevSzi: 18, newSzi: 16, pnl: 7 });
  });

  it('n’envoie rien si le mouvement net reste sous le seuil', () => {
    const { sent, t } = setup();
    t.offer(ev('INCREASE', 10, 12, 0));
    t.offer(ev('INCREASE', 12, 13, MIN));
    t.offer(ev('DECREASE', 13, 12.5, 2 * MIN));
    vi.advanceTimersByTime(15 * MIN);
    expect(sent).toHaveLength(0);
  });

  it('ouvertures, clôtures, retournements et liquidations passent tout de suite et annulent le résumé', () => {
    const { sent, t } = setup();
    t.offer(ev('INCREASE', 10, 12, 0));
    t.offer(ev('INCREASE', 12, 14, MIN));
    expect(t.offer(ev('CLOSE', 14, 0, 2 * MIN))).toBe(true);
    expect(t.offer(ev('OPEN', 0, 3, 3 * MIN))).toBe(true);
    vi.advanceTimersByTime(15 * MIN);
    expect(sent).toHaveLength(0);
    // après une clôture, le premier renforcement repart sans attente
    expect(t.offer(ev('INCREASE', 3, 4, 4 * MIN))).toBe(true);
  });

  it('les cryptos et les wallets sont indépendants', () => {
    const { t } = setup();
    expect(t.offer(ev('INCREASE', 10, 12, 0))).toBe(true);
    expect(t.offer({ ...ev('INCREASE', 10, 12, 0), coin: 'ETH' })).toBe(true);
    expect(t.offer({ ...ev('INCREASE', 10, 12, 0), address: '0xb' })).toBe(true);
  });

  it('une fois la période écoulée sans rien retenu, le renforcement suivant passe', () => {
    const { t } = setup();
    t.offer(ev('INCREASE', 10, 12, 0));
    vi.advanceTimersByTime(15 * MIN);
    expect(t.offer(ev('INCREASE', 12, 14, 16 * MIN))).toBe(true);
  });

  describe('variation minimale (minChange)', () => {
    const setupMin = () => {
      const sent: TrackerEvent[] = [];
      const t = new AlertThrottle({ cooldownMs: 60 * MIN, threshold: 0.25, minChange: 0.25, send: (e) => sent.push(e) });
      return { sent, t };
    };

    it('un petit renforcement isolé ne prévient pas', () => {
      const { sent, t } = setupMin();
      expect(t.offer(ev('INCREASE', 10, 11, 0))).toBe(false);
      vi.advanceTimersByTime(60 * MIN);
      expect(sent).toHaveLength(0);
    });

    it('un renforcement d’au moins 25 % passe tout de suite', () => {
      const { t } = setupMin();
      expect(t.offer(ev('INCREASE', 10, 13, 0))).toBe(true);
    });

    it('des petits pas qui cumulent 25 % sont résumés à la fin de l’heure', () => {
      const { sent, t } = setupMin();
      expect(t.offer(ev('INCREASE', 10, 11, 0))).toBe(false);
      expect(t.offer(ev('INCREASE', 11, 12, MIN))).toBe(false);
      expect(t.offer(ev('INCREASE', 12, 13, 2 * MIN))).toBe(false);
      vi.advanceTimersByTime(60 * MIN);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'INCREASE', prevSzi: 10, newSzi: 13 });
    });
  });

  it('stop annule les résumés en attente', () => {
    const { sent, t } = setup();
    t.offer(ev('INCREASE', 10, 12, 0));
    t.offer(ev('INCREASE', 12, 16, MIN));
    t.stop();
    vi.advanceTimersByTime(15 * MIN);
    expect(sent).toHaveLength(0);
  });
});
