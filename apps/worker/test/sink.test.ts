import { describe, expect, it, vi } from 'vitest';
import { applySelection, listRecentEvents, openDb } from '@copyledger/core/db';
import type { TrackerEvent } from '@copyledger/core/types';
import { createEventSink, planDiscoveryAlerts, trackingEvent } from '../src/sink';

const ev = (sizeUsd: number): TrackerEvent => ({
  type: 'OPEN', address: '0xa', coin: 'BTC', side: 'LONG', sizeUsd, prevSzi: 0, newSzi: 1,
  leverage: 5, entryPx: 1, pnl: null, time: 1,
});

function setup() {
  const db = openDb(':memory:');
  applySelection(db, [{ address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: null }], 0);
  const send = vi.fn(async (_alert: unknown) => {});
  const publish = vi.fn();
  const sink = createEventSink({
    db, minNotionalUsd: 50_000, dashboardUrl: 'http://x', senders: [{ name: 's', send }], publish, log: () => {},
  });
  return { db, send, publish, sink };
}

describe('createEventSink', () => {
  it('enregistre et publie sans alerter sous la taille minimale', async () => {
    const { db, send, publish, sink } = setup();
    const stored = await sink(ev(10_000));
    expect(stored.alerted).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith({ kind: 'event', event: stored });
    expect(listRecentEvents(db, 5)).toHaveLength(1);
  });
  it('alerte au-dessus de la taille minimale, avec le rang du wallet', async () => {
    const { send, sink } = setup();
    expect((await sink(ev(60_000))).alerted).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('#1 (score 0.90)') }));
  });
  it('mesure la taille sur la plus grosse position, avant ou après (FLIP, DECREASE)', async () => {
    const { send, sink } = setup();
    // short de 100 k$ retourné en long de 2 800 $
    const flip: TrackerEvent = { ...ev(2800), type: 'FLIP', prevSzi: -141, newSzi: 3.84 };
    expect((await sink(flip)).alerted).toBe(true);
    // long de 100 k$ allégé à 10 k$
    const dec: TrackerEvent = { ...ev(10_000), type: 'DECREASE', prevSzi: 10, newSzi: 1 };
    expect((await sink(dec)).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('espace les renforcements d’un même wallet et résume le mouvement net', async () => {
    vi.useFakeTimers();
    try {
      const db = openDb(':memory:');
      const send = vi.fn(async (_a: unknown) => {});
      const sink = createEventSink({
        db, minNotionalUsd: 50_000, dashboardUrl: 'http://x', publish: () => {}, log: () => {},
        senders: [], dispatch: async (a) => { await send(a); return true; },
        throttle: { cooldownMs: 15 * 60_000, threshold: 0.1 },
      });
      const inc = (p: number, n: number): TrackerEvent =>
        ({ ...ev(n * 10_000), type: 'INCREASE', prevSzi: p, newSzi: n });
      expect((await sink(inc(10, 12))).alerted).toBe(true);
      expect((await sink(inc(12, 14))).alerted).toBe(false);
      expect((await sink(inc(14, 16))).alerted).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(send).toHaveBeenCalledTimes(2);
      sink.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it('alerte toujours sur les entrées et sorties du suivi', async () => {
    const { send, sink } = setup();
    await sink(trackingEvent('EXIT_TRACKING', '0xa', 5));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("alerte même si la publication échoue", async () => {
    const { send, publish, sink } = setup();
    publish.mockImplementation(() => { throw new Error('boom'); });
    expect((await sink(ev(60_000))).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('planDiscoveryAlerts', () => {
  it('première découverte : un seul résumé, pas d’alerte par wallet', () => {
    const plan = planDiscoveryAlerts({
      trackedBefore: 0, entered: Array.from({ length: 50 }, (_, i) => `0x${i}`), exited: [], wsCount: 10, pollCount: 40,
    }, 'http://x');
    expect(plan.alertPerWallet).toBe(false);
    expect(plan.summary?.title).toBe('⭐️ Suivi initialisé : 50 wallets (10 en WebSocket, 40 en polling)');
    expect(plan.summary?.body).toBe('→ http://x/wallets');
  });
  it('découvertes suivantes : une alerte par entrée ou sortie, pas de résumé', () => {
    const plan = planDiscoveryAlerts({ trackedBefore: 50, entered: ['0xa'], exited: ['0xb'], wsCount: 10, pollCount: 40 }, 'http://x');
    expect(plan).toEqual({ alertPerWallet: true, summary: null });
  });
  it('aucune entrée : pas de résumé', () => {
    expect(planDiscoveryAlerts({ trackedBefore: 0, entered: [], exited: [], wsCount: 0, pollCount: 0 }, 'http://x'))
      .toEqual({ alertPerWallet: true, summary: null });
  });
});

describe('createEventSink sans alerte individuelle', () => {
  it('enregistre et publie sans envoyer quand alert vaut false', async () => {
    const { db, send, publish, sink } = setup();
    const stored = await sink(trackingEvent('ENTER_TRACKING', '0xa', 5), { alert: false });
    expect(stored.alerted).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(listRecentEvents(db, 5)).toHaveLength(1);
  });
  it('utilise le dispatch fourni', async () => {
    const db = openDb(':memory:');
    const dispatch = vi.fn(async () => true);
    const sink = createEventSink({ db, minNotionalUsd: 0, dashboardUrl: 'http://x', senders: [], dispatch, publish: () => {}, log: () => {} });
    await sink(ev(10));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
