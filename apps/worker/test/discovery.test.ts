import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@copyledger/core/config';
import { applySelection, getTrackedWallets, listCandidates, openDb, setPinned } from '@copyledger/core/db';
import type { Fill, LeaderboardEntry, PerpHistory } from '@copyledger/core/types';
import { discoveryDue, runDiscovery } from '../src/discovery';

const HOUR = 3_600_000;
const NOW = 1_000 * HOUR;
const base = loadConfig(fileURLToPath(new URL('../../../config/scoring.yaml', import.meta.url)), { local: false });
const cfg = {
  ...base,
  trackedCount: 2,
  websocketCount: 1,
  filters: { ...base.filters, minTradeCount: 3, minAccountValue: 1000 },
};

/** n allers-retours d'1 h, gagnants si win, notionnel 1 000 $. */
function roundTrips(n: number, win: (i: number) => boolean): Fill[] {
  const out: Fill[] = [];
  for (let i = 0; i < n; i++) {
    const t = NOW - (n - i) * 2 * HOUR;
    const f = { coin: 'BTC', px: 100, sz: 10, dir: '', fee: 0, feeToken: 'USDC', liquidatedUser: null };
    out.push({ ...f, side: 'B' as const, startPosition: 0, time: t, closedPnl: 0 });
    out.push({ ...f, side: 'A' as const, startPosition: 10, time: t + HOUR, closedPnl: win(i) ? 50 : -20 });
  }
  return out;
}

const entry = (address: string): LeaderboardEntry =>
  ({ address, accountValue: 10_000, pnl30d: 1, roi30d: 0.1, vlm30d: 1, roiAllTime: 0.2 });
const history: PerpHistory = { accountValue: [{ time: 0, value: 10_000 }], pnl: [{ time: 0, value: 0 }] };

const windows: (string | undefined)[] = [];

function fakeClient(fills: Record<string, Fill[]>) {
  return {
    leaderboard: async () => Object.keys(fills).map(entry),
    recentFills: async (user: string) => fills[user] ?? [],
    portfolio: async (_user: string, _priority?: string, window?: string) => {
      windows.push(window);
      return history;
    },
  };
}

describe('runDiscovery', () => {
  it('rapporte chaque candidat analysé avec ses motifs de rejet, même sans retenu', async () => {
    const db = openDb(':memory:');
    const client = fakeClient({ '0xfew': roundTrips(2, () => true), '0xfew2': roundTrips(1, () => true) });
    const logs: string[] = [];
    let analysed: { address: string; reasons: string[] }[] = [];
    await expect(runDiscovery({
      client, db, cfg, now: () => NOW, log: (m) => logs.push(m), onAnalysed: (a) => { analysed = a; },
    })).rejects.toThrow('aucun candidat');
    expect(analysed.map((a) => [a.address, a.reasons])).toEqual([['0xfew', ['minTradeCount']], ['0xfew2', ['minTradeCount']]]);
    expect(logs.some((l) => l.includes('minTradeCount 2'))).toBe(true);
  });

  it('score, sélectionne et calcule les entrées/sorties', async () => {
    const db = openDb(':memory:');
    applySelection(db, [{ address: '0xold', mode: 'ws', rank: 1, score: 1, metrics: null }], 0);
    const client = fakeClient({
      '0xgood': roundTrips(10, () => true),
      '0xmid': roundTrips(10, (i) => i % 2 === 0),
      '0xbad': roundTrips(10, (i) => i % 4 === 0),
      '0xfew': roundTrips(2, () => true), // éliminé : trop peu de trades
    });
    const r = await runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} });
    expect(r.selection.map((s) => [s.address, s.mode])).toEqual([['0xgood', 'ws'], ['0xmid', 'poll']]);
    expect(r.entered.sort()).toEqual(['0xgood', '0xmid']);
    expect(r.exited).toEqual(['0xold']);
    expect(getTrackedWallets(db).map((w) => w.address)).toEqual(['0xgood', '0xmid']);
    expect(windows.at(-1)).toBe('perpMonth'); // drawdown mesuré sur 30 jours
  });

  it('ignore les fills antérieurs à la fenêtre d’analyse', async () => {
    const db = openDb(':memory:');
    const old = roundTrips(10, () => true).map((f) => ({ ...f, time: f.time - 40 * 24 * HOUR }));
    await expect(runDiscovery({ client: fakeClient({ '0xold': old }), db, cfg, now: () => NOW, log: () => {} }))
      .rejects.toThrow('aucun candidat');
  });

  it('garde les épinglés dans la sélection', async () => {
    const db = openDb(':memory:');
    setPinned(db, '0xpin', true, 0);
    const client = fakeClient({ '0xgood': roundTrips(10, () => true), '0xmid': roundTrips(10, (i) => i % 2 === 0) });
    const r = await runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} });
    expect(r.selection.map((s) => s.address)).toEqual(['0xgood', '0xpin']);
  });

  it('ne touche à rien si aucun candidat ne passe', async () => {
    const db = openDb(':memory:');
    applySelection(db, [{ address: '0xold', mode: 'ws', rank: 1, score: 1, metrics: null }], 0);
    const client = fakeClient({ '0xfew': roundTrips(1, () => true) });
    await expect(runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} })).rejects.toThrow('aucun candidat');
    expect(getTrackedWallets(db).map((w) => w.address)).toEqual(['0xold']);
  });

  it('annule si plus de la moitié des candidats sont en erreur, sans toucher à la liste', async () => {
    const db = openDb(':memory:');
    applySelection(db, [{ address: '0xold', mode: 'ws', rank: 1, score: 1, metrics: null }], 0);
    const good = fakeClient({ '0xgood': roundTrips(10, () => true), '0xe1': [], '0xe2': [] });
    const client = {
      ...good,
      recentFills: async (user: string) => { if (user.startsWith('0xe')) throw new Error('HTTP 500'); return good.recentFills(user); },
    };
    await expect(runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} }))
      .rejects.toThrow('découverte annulée : 2/3 candidats en erreur');
    expect(getTrackedWallets(db).map((w) => w.address)).toEqual(['0xold']);
  });

  it('enregistre la photo de tous les candidats, retenus et rejetés, avec rangs, motifs, suivi et base de mesure', async () => {
    const db = openDb(':memory:');
    const client = fakeClient({
      '0xgood': roundTrips(10, () => true),
      '0xmid': roundTrips(10, (i) => i % 2 === 0),
      '0xbad': roundTrips(10, (i) => i % 4 === 0),
      '0xfew': roundTrips(2, () => true), // rejeté : trop peu de trades
    });
    await runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} });
    const rows = listCandidates(db);
    expect(rows.map((r) => [r.address, r.rawRank, r.runTime])).toEqual([['0xgood', 1, NOW], ['0xmid', 2, NOW], ['0xbad', 3, NOW], ['0xfew', 4, NOW]]);
    const [good, mid, bad, few] = rows;
    // base de mesure : derniers points de l'historique téléchargé (history : valeur 10 000, gain cumulé 0 à t = 0)
    expect(good!.base).toEqual({ time: 0, pnl: 0, value: 10_000 });
    expect(good).toMatchObject({ status: 'retenu', reasons: [], scoreRank: 1, tracked: true });
    expect(mid).toMatchObject({ status: 'retenu', scoreRank: 2, tracked: true });
    expect(good!.score).toBeGreaterThan(mid!.score!);
    expect(bad!.tracked).toBe(false); // hors du plafond de 2 suivis
    expect((bad!.status === 'retenu') === (bad!.scoreRank !== null)).toBe(true);
    expect(few).toMatchObject({ status: 'rejeté', reasons: ['minTradeCount'], score: null, scoreRank: null, tracked: false });
  });

  it('enregistre la photo des rejetés même si aucun candidat ne passe, avant l\'erreur', async () => {
    const db = openDb(':memory:');
    const client = fakeClient({ '0xfew': roundTrips(2, () => true), '0xfew2': roundTrips(1, () => true) });
    await expect(runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} })).rejects.toThrow('aucun candidat');
    expect(listCandidates(db).map((r) => [r.address, r.status, r.scoreRank, r.tracked])).toEqual([
      ['0xfew', 'rejeté', null, false], ['0xfew2', 'rejeté', null, false],
    ]);
  });

  it('garde une base de mesure vide quand l\'historique est vide', async () => {
    const db = openDb(':memory:');
    const client = { ...fakeClient({ '0xgood': roundTrips(10, () => true) }), portfolio: async () => ({ accountValue: [], pnl: [] }) };
    await runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} });
    expect(listCandidates(db)[0]!.base).toBeNull();
  });

  it('ne fait pas échouer la découverte si la photo ne peut pas être enregistrée', async () => {
    // base dont l'écriture de la photo échoue : la 1re transaction (applySelection) passe, la 2e (la photo) lève
    const real = openDb(':memory:');
    let transactions = 0;
    const db = Object.create(real, {
      transaction: { value: (...a: Parameters<typeof real.transaction>) => { if (++transactions > 1) throw new Error('disque plein'); return real.transaction(...a); } },
    });
    const logs: string[] = [];
    const client = fakeClient({ '0xgood': roundTrips(10, () => true), '0xmid': roundTrips(10, (i) => i % 2 === 0) });
    const r = await runDiscovery({ client, db, cfg, now: () => NOW, log: (m) => logs.push(m) });
    expect(r.selection.map((s) => s.address)).toEqual(['0xgood', '0xmid']);
    expect(logs.some((l) => l.includes('photo des candidats non enregistrée'))).toBe(true);
  });

  it('tolère jusqu’à la moitié de candidats en erreur', async () => {
    const db = openDb(':memory:');
    const good = fakeClient({ '0xgood': roundTrips(10, () => true), '0xe1': [] });
    const client = {
      ...good,
      recentFills: async (user: string) => { if (user.startsWith('0xe')) throw new Error('HTTP 500'); return good.recentFills(user); },
    };
    const r = await runDiscovery({ client, db, cfg, now: () => NOW, log: () => {} });
    expect(r.selection.map((s) => s.address)).toEqual(['0xgood']);
  });
});

describe('discoveryDue', () => {
  const HOUR = 3_600_000;
  const now = 100 * HOUR;
  const due = (o: Partial<Parameters<typeof discoveryDue>[0]>) => discoveryDue({ now, lastSuccess: null, lastAttempt: null, failures: 0, ...o });

  it('une fois par jour après une réussite', () => {
    expect(due({})).toBe(true);
    expect(due({ lastSuccess: now - 23 * HOUR, lastAttempt: now - 23.5 * HOUR })).toBe(false);
    expect(due({ lastSuccess: now - 24 * HOUR })).toBe(true);
  });

  it('après un échec : retentée au bout d’1 h, puis 2, 4… et 24 h au plus', () => {
    const old = now - 30 * HOUR;
    for (const [failures, wait] of [[1, 1], [2, 2], [3, 4], [5, 16], [6, 24], [50, 24]] as const) {
      expect(due({ lastSuccess: old, failures, lastAttempt: now - (wait - 0.5) * HOUR })).toBe(false);
      expect(due({ lastSuccess: old, failures, lastAttempt: now - wait * HOUR })).toBe(true);
      // Le contrôle est horaire : quelques secondes manquantes ne doivent pas coûter une heure.
      expect(due({ lastSuccess: old, failures, lastAttempt: now - wait * HOUR + 5_000 })).toBe(true);
    }
  });

  it('échec d’une découverte lancée à la main : pas de relance avant l’échéance du jour', () => {
    expect(due({ lastSuccess: now - 3 * HOUR, failures: 1, lastAttempt: now - 2 * HOUR })).toBe(false);
  });
});
