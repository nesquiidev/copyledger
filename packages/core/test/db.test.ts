import { beforeEach, describe, expect, it } from 'vitest';
import {
  applySelection, getLastDiscoveryTime, getPinnedAddresses, getPositions, getScoreHistory,
  getTrackedWallets, getWallet, getWallets, insertEvent, insertSnapshots, listRecentEvents,
  countAlertedEvents, listAlertedEvents,
  openDb, replacePositions, setPinned, trackManually, type Db,
} from '../src/db';
import type { Metrics, Position, TrackerEvent } from '../src/types';

const metrics: Metrics = {
  winRate: 0.6, profitFactor: 2, roi30d: 0.1, roiAllTime: 0.5, maxDrawdown: 0.1,
  tradeCount: 40, avgHoldMinutes: 120, accountValue: 1e6, avgLeverage: 3,
};
const pos = (coin: string, szi: number): Position => ({
  coin, szi, entryPx: 100, leverage: 5, positionValue: Math.abs(szi) * 100, unrealizedPnl: 1, liquidationPx: null,
});
const ev = (time: number, address = '0xa'): TrackerEvent => ({
  type: 'OPEN', address, coin: 'BTC', side: 'LONG', sizeUsd: 1000, prevSzi: 0, newSzi: 1,
  leverage: 5, entryPx: 100, pnl: null, time,
});

let db: Db;
beforeEach(() => { db = openDb(':memory:'); });

describe('db', () => {
  it('applique une sélection et remplace la précédente', () => {
    applySelection(db, [
      { address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics },
      { address: '0xb', mode: 'poll', rank: 2, score: 0.5, metrics },
    ], 1);
    applySelection(db, [{ address: '0xb', mode: 'ws', rank: 1, score: 0.8, metrics }], 2);
    const tracked = getTrackedWallets(db);
    expect(tracked.map((w) => [w.address, w.mode, w.rank])).toEqual([['0xb', 'ws', 1]]);
    expect(getWallet(db, '0xa')).toMatchObject({ tracked: false, mode: null, rank: null });
    expect(getWallet(db, '0xb')?.metrics).toEqual(metrics);
  });

  it('épingle une adresse inconnue et la suit à la main', () => {
    setPinned(db, '0xc', true, 5);
    expect(getPinnedAddresses(db)).toEqual(['0xc']);
    expect(getWallet(db, '0xc')?.tracked).toBe(false);
    trackManually(db, '0xc', 6);
    expect(getWallet(db, '0xc')).toMatchObject({ tracked: true, mode: 'poll', pinned: true });
    setPinned(db, '0xc', false, 7);
    expect(getPinnedAddresses(db)).toEqual([]);
  });

  it('remplace les positions et met à jour lastSeenAt', () => {
    applySelection(db, [{ address: '0xa', mode: 'ws', rank: 1, score: 1, metrics }], 1);
    replacePositions(db, '0xa', [pos('BTC', 1), pos('ETH', -2)], 10);
    replacePositions(db, '0xa', [pos('ETH', -3)], 20);
    expect(getPositions(db, '0xa')).toEqual([pos('ETH', -3)]);
    expect(getWallet(db, '0xa')?.lastSeenAt).toBe(20);
  });

  it('enregistre et liste les événements du plus récent au plus ancien', () => {
    const a = insertEvent(db, ev(1), true);
    insertEvent(db, ev(2, '0xb'), false);
    expect(a).toMatchObject({ id: 1, alerted: true, coin: 'BTC' });
    expect(listRecentEvents(db, 10).map((e) => e.time)).toEqual([2, 1]);
    expect(listRecentEvents(db, 10, '0xa').map((e) => e.address)).toEqual(['0xa']);
  });

  it('compte et liste les alertes de la période, même noyées sous des centaines d\'événements plus récents', () => {
    insertEvent(db, ev(5), true); // avant la période
    insertEvent(db, ev(10), true);
    insertEvent(db, ev(20), true);
    for (let i = 0; i < 400; i++) insertEvent(db, ev(100 + i), false);
    expect(countAlertedEvents(db, 10)).toBe(2);
    expect(listAlertedEvents(db, 10, 10).map((e) => e.time)).toEqual([20, 10]);
    expect(listAlertedEvents(db, 10, 1).map((e) => e.time)).toEqual([20]);
  });

  it('garde un historique des scores', () => {
    expect(getLastDiscoveryTime(db)).toBeNull();
    insertSnapshots(db, [{ address: '0xa', metrics, score: 0.7, rank: 1 }], 100);
    insertSnapshots(db, [{ address: '0xa', metrics, score: 0.8, rank: 1 }], 200);
    expect(getScoreHistory(db, '0xa')).toEqual([{ time: 100, score: 0.7 }, { time: 200, score: 0.8 }]);
    expect(getLastDiscoveryTime(db)).toBe(200);
  });

  it('trie les wallets par rang, nulls à la fin', () => {
    setPinned(db, '0xz', true, 1);
    applySelection(db, [
      { address: '0xb', mode: 'poll', rank: 2, score: 0.5, metrics },
      { address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics },
    ], 1);
    expect(getWallets(db).map((w) => w.address)).toEqual(['0xa', '0xb', '0xz']);
  });
});
