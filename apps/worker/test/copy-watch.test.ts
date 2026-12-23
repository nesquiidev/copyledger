// apps/worker/test/copy-watch.test.ts
import { describe, expect, it, vi } from 'vitest';
import { copySchema, type CopyConfig } from '@copyledger/core/config';
import {
  applySelection, getCopyEquity, getCopyOverview, getTrackedWallets, listWatchProposals, loadCopyState, openDb, replacePositions, upsertWatchOverride,
} from '@copyledger/core/db';
import type { Metrics } from '@copyledger/core/types';
import type { ClaudeResult, RunClaude } from '../src/claude-runner';
import { CopyService } from '../src/copy';
import { formatCopyReport } from '../src/copy-format';
import { WatchAgent } from '../src/watch';
import type { LiveBroker } from '../src/live-broker';

const T0 = Date.UTC(2026, 11, 14, 10, 0, 5);
const neutralGuards = { liquidityShare: 1, coinShare: 1, traderMaxDayDrop: 1, traderMaxLeverage: 1e9 };
const makeCfg = (watch: Record<string, unknown> = {}, guards: Record<string, unknown> = {}): CopyConfig => copySchema.parse({
  enabled: true, startingCapital: 10_000, traders: 10, maxLeverage: 5, dailyStopPct: 0.05, feeRate: 0.00045, minOrderUsd: 10,
  rebalanceBand: 0.05, rebalanceIntervalMs: 30_000, guards: { ...neutralGuards, ...guards },
  supervisor: { mode: 'off' }, watch: { settingsHour: 23, ...watch },
});
const metrics = (accountValue: number) => ({
  winRate: 0.5, profitFactor: 2, roi30d: 0.1, roiAllTime: 0.2, maxDrawdown: 0.1,
  tradeCount: 20, avgHoldMinutes: 60, accountValue, avgLeverage: 2,
}) as Metrics;
const pos = (coin: string, szi: number) => ({ coin, szi, entryPx: 1, leverage: 1, positionValue: 0, unrealizedPnl: 0, liquidationPx: null });
const book = (mid: number) => ({ bids: [{ px: mid - 1, sz: 1e6 }], asks: [{ px: mid + 1, sz: 1e6 }] });

function setup(
  cfg: CopyConfig, extra: Partial<ConstructorParameters<typeof CopyService>[0]> = {}, prepare?: (db: ReturnType<typeof openDb>) => void,
) {
  const db = openDb(':memory:');
  applySelection(db, [{ address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) }], 0);
  replacePositions(db, '0xa', [pos('BTC', 10)], 0);
  prepare?.(db); // avant la construction : les surcharges sont lues au démarrage
  let now = T0;
  const dispatch = vi.fn(async (_a: unknown) => true);
  const svc = new CopyService({
    db, cfg, dispatch, dashboardUrl: 'http://x', log: () => {}, priceTtlMs: 0, now: () => now,
    fetchBook: async () => book(50_000), fetchMids: async () => ({ BTC: 50_000 }),
    fetchMarkets: async () => ({ markets: { BTC: { szDecimals: 5, maxLeverage: 40 } }, ctxs: { BTC: { funding: 0.0001, oraclePx: 50_000, markPx: 50_000 } } }),
    ...extra,
  });
  return { db, svc, dispatch, setNow: (t: number) => { now = t; } };
}
const begin = (svc: CopyService, db: ReturnType<typeof openDb>) => {
  svc.setTop(getTrackedWallets(db));
  svc.onAccountValue('0xa', 1_000_000);
  svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
};
const ok = (output: unknown): ClaudeResult => ({ ok: true, output, durationMs: 4 });
const flagA = vi.fn(async (): Promise<ClaudeResult> => ok({ traders: [{ adresse: '0xa', action: 'mettre_de_côté', raison: 'levier à 18×' }] }));
const valider = vi.fn(async (): Promise<ClaudeResult> => ok({ verdict: 'valider', raison: 'chiffres solides' }));

describe('CopyService — agent de veille', () => {
  it('n’existe qu’avec les deux lanceurs, un mode autre que off, et sans compte réel', () => {
    const run = flagA as unknown as RunClaude;
    expect(setup(makeCfg(), { runWatch: run, runValidate: run }).svc.watchEnabled).toBe(true);
    expect(setup(makeCfg()).svc.watchEnabled).toBe(false);
    expect(setup(makeCfg(), { runWatch: run }).svc.watchEnabled).toBe(false);
    expect(setup(makeCfg({ mode: 'off' }), { runWatch: run, runValidate: run }).svc.watchEnabled).toBe(false);
    const live = { mode: 'blanc' as const, broker: {} as LiveBroker, maxOrderUsd: 25, maxSlippage: 0.01 };
    expect(setup(makeCfg(), { runWatch: run, runValidate: run, live }).svc.watchEnabled).toBe(false);
  });

  it('actif : une mise de côté validée solde les copies du trader, journalisée et alertée', async () => {
    flagA.mockClear();
    valider.mockClear();
    const { db, svc, dispatch } = setup(makeCfg({ mode: 'actif' }), { runWatch: flagA as unknown as RunClaude, runValidate: valider as unknown as RunClaude });
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.01]]);
    svc.tick();
    await svc.idle();
    await svc.idle();
    expect(flagA).toHaveBeenCalledTimes(1);
    expect(listWatchProposals(db, 5)[0]).toMatchObject({ target: '0xa', status: 'appliquée' });
    expect(loadCopyState(db)!.positions).toEqual([]);
    const journal = getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 }).journal;
    expect(journal.some((e) => e.kind === 'agent' && e.message.includes('mis de côté jusqu\'à demain'))).toBe(true);
    expect(dispatch.mock.calls.some(([a]) => (a as { title: string }).title.startsWith('🛰️ Veille'))).toBe(true);
  });

  it('observation : la proposition est enregistrée, les copies restent', async () => {
    flagA.mockClear();
    const { db, svc } = setup(makeCfg({ mode: 'observation' }), { runWatch: flagA as unknown as RunClaude, runValidate: valider as unknown as RunClaude });
    begin(svc, db);
    await svc.idle();
    svc.tick();
    await svc.idle();
    await svc.idle();
    expect(listWatchProposals(db, 5)[0]).toMatchObject({ status: 'observée' });
    expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
  });

  it('actif : une surcharge de plafond par crypto est lue à chaud ; en observation elle est ignorée', async () => {
    // 0xa : 10 BTC pour 100 000 $ de compte → cible 0,1 BTC = 5 000 $ ; plafond 0,04 × 5 × 10 000 = 2 000 $ → 0,04 BTC
    const run = flagA as unknown as RunClaude;
    for (const [mode, expected] of [['actif', 0.04], ['observation', 0.1]] as const) {
      // 0,04 est sous les bornes par défaut (0,2 à 0,4) : le test les abaisse, une surcharge hors bornes n'étant plus lue
      const { db, svc } = setup(makeCfg({ mode, bounds: { coinShare: { min: 0.01, max: 0.4 } } }, { coinShare: 1 }), { runWatch: run, runValidate: run }, (d) => {
        upsertWatchOverride(d, { setting: 'coinShare', value: 0.04, proposalId: 1, effectiveAt: T0, expiresAt: T0 + 7 * 86_400_000 });
      });
      svc.setTop(getTrackedWallets(db));
      svc.onAccountValue('0xa', 100_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      await svc.idle();
      expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', expected]]);
    }
  });

  it('une surcharge de la base hors des bornes actuelles, ou d\'un réglage inconnu, n\'est lue ni par la veille ni par les garde-fous', async () => {
    const run = flagA as unknown as RunClaude;
    // bornes par défaut 0,2 à 0,4 : 0,04 est hors bornes → le plafond par crypto reste celui de la config (1 : aucun)
    const { db, svc } = setup(makeCfg({ mode: 'actif' }, { coinShare: 1 }), { runWatch: run, runValidate: run }, (d) => {
      upsertWatchOverride(d, { setting: 'coinShare', value: 0.04, proposalId: 1, effectiveAt: T0, expiresAt: T0 + 7 * 86_400_000 });
      upsertWatchOverride(d, { setting: 'maxLeverage' as 'coinShare', value: 0.001, proposalId: 2, effectiveAt: T0, expiresAt: T0 + 7 * 86_400_000 });
    });
    svc.setTop(getTrackedWallets(db));
    svc.onAccountValue('0xa', 100_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.1]]);
    const internals = svc as unknown as { guards(): Record<string, number>; watch: WatchAgent };
    expect(internals.watch.overrides(T0)).toEqual({});
    expect(internals.guards().coinShare).toBe(1);
  });

  it('annulation par le service : inconnue ou veille absente', () => {
    const { svc } = setup(makeCfg());
    expect(svc.cancelWatch(1)).toEqual({ ok: false, error: 'veille inactive' });
    expect(svc.accountId).toBeNull();
  });
});

describe('CopyService — robustesse du tick de la veille', () => {
  it('une exception du tick de la veille est journalisée et ne retient ni la valorisation ni le rééquilibrage', async () => {
    const spy = vi.spyOn(WatchAgent.prototype, 'tick').mockImplementation(() => { throw new Error('boom'); });
    try {
      const log = vi.fn();
      const run = flagA as unknown as RunClaude;
      const { db, svc } = setup(makeCfg({ mode: 'actif' }), { runWatch: run, runValidate: run, log });
      begin(svc, db);
      await svc.idle();
      expect(getCopyEquity(db, 0, 100)).toEqual([]); // la valorisation ne vient que de tick()
      expect(() => svc.tick()).not.toThrow();
      await svc.idle();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getCopyEquity(db, 0, 100)).toHaveLength(1); // la valorisation du tick a eu lieu
      expect(log).toHaveBeenCalledWith('copie : veille (tick) : boom');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('CopyService — contribution signée d\'un trader (mesure à 24 h)', () => {
  it('deux traders opposés sur BTC : A compte en long, B en short, à l\'échelle de la copie', async () => {
    const { db, svc } = setup(makeCfg(), {}, (d) => {
      applySelection(d, [
        { address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) },
        { address: '0xb', mode: 'ws', rank: 2, score: 0.8, metrics: metrics(500_000) },
      ], 0);
      replacePositions(d, '0xb', [pos('BTC', -6)], 0);
    });
    svc.setTop(getTrackedWallets(db));
    svc.onAccountValue('0xa', 1_000_000);
    svc.onAccountValue('0xb', 500_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    svc.onPositions('0xb', [{ coin: 'BTC', szi: -6 }]);
    await svc.idle();
    // équité ≈ 10 000 $ (moins quelques cents de frais), 10 emplacements : 1 000 $ par trader.
    // A : 10 × 1 000 / 1 000 000 = +0,01 BTC ; B : −6 × 1 000 / 500 000 = −0,012 BTC ; cible nette −0,002 BTC (100 $, sous tout plafond : facteur 1).
    const host = (svc as unknown as { watchHost(): { positionsOf(a: string): { coin: string; sz: number; refPx: number }[] } }).watchHost();
    const a = host.positionsOf('0xa');
    const b = host.positionsOf('0xb');
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]!.sz).toBeGreaterThan(0);
    expect(b[0]!.sz).toBeLessThan(0);
    expect(a[0]!.sz).toBeCloseTo(0.01, 5);
    expect(b[0]!.sz).toBeCloseTo(-0.012, 5);
    expect(a[0]!.refPx).toBe(50_000);
    expect(host.positionsOf('0xinconnu')).toEqual([]);
  });
});

describe('CopyService — traders qu\'un réglage écarterait (limite des traders mis de côté)', () => {
  type Host = {
    wouldSideline(setting: string, value: number): number | null; sidelinedCount(): number; sideline(a: string, r: string): boolean;
  };
  it('compte les traders copiés et non écartés que la nouvelle valeur écarterait en plus', async () => {
    const { db, svc } = setup(makeCfg({ mode: 'actif' }), { runWatch: flagA as unknown as RunClaude, runValidate: valider as unknown as RunClaude }, (d) => {
      applySelection(d, ['0xa', '0xb', '0xc', '0xd'].map((address, i) => (
        { address, mode: 'ws' as const, rank: i + 1, score: 0.9, metrics: metrics(1_000_000) }
      )), 0);
    });
    svc.setTop(getTrackedWallets(db));
    // BTC à 50 000 $ sur un compte de 1 M$ : 10 → 0,5× ; 100 → 5× ; 300 → 15× ; 500 → 25×
    for (const [a, szi] of [['0xa', 10], ['0xb', 100], ['0xc', 300], ['0xd', 500]] as const) {
      svc.onAccountValue(a, 1_000_000);
      svc.onPositions(a, [{ coin: 'BTC', szi }]);
    }
    await svc.idle();
    const host = (svc as unknown as { watchHost(): Host }).watchHost();
    expect(host.sidelinedCount()).toBe(0);
    expect(host.wouldSideline('traderMaxLeverage', 30)).toBe(0);
    expect(host.wouldSideline('traderMaxLeverage', 20)).toBe(1); // 0xd seul (25×)
    expect(host.wouldSideline('traderMaxLeverage', 8)).toBe(2); // 0xc (15×) et 0xd
    expect(host.wouldSideline('traderMaxLeverage', 4)).toBe(3);
    // un trader déjà écarté n'est pas compté deux fois
    expect(host.sideline('0xd', 'test')).toBe(true);
    expect(host.sidelinedCount()).toBe(1);
    expect(host.wouldSideline('traderMaxLeverage', 8)).toBe(1);
    // perte du jour : 0xa perd 30 % depuis le début du jour
    svc.onAccountValue('0xa', 700_000);
    expect(host.wouldSideline('traderMaxDayDrop', 0.35)).toBe(0);
    expect(host.wouldSideline('traderMaxDayDrop', 0.25)).toBe(1);
    // ces deux réglages n'écartent aucun trader
    expect(host.wouldSideline('coinShare', 0.2)).toBe(0);
    expect(host.wouldSideline('liquidityShare', 0.05)).toBe(0);
  });

  it('classement ou prix pas encore connus : l\'effet d\'un réglage qui écarte est inconnu (null), pas nul', () => {
    const { svc } = setup(makeCfg({ mode: 'actif' }), {}, () => {});
    const host = (svc as unknown as { watchHost(): Host }).watchHost();
    expect(host.wouldSideline('traderMaxLeverage', 8)).toBeNull();
    expect(host.wouldSideline('traderMaxDayDrop', 0.15)).toBeNull();
    expect(host.wouldSideline('coinShare', 0.2)).toBe(0); // n'écarte personne, quel que soit l'état
  });

  it('un levier plus bas ne passe pas dans les faits : le rééquilibrage écarte bien ces traders', async () => {
    // contrôle de cohérence : la valeur essayée par wouldSideline est celle qu'appliquerait activeTraders
    const { db, svc } = setup(makeCfg({ mode: 'actif' }, { traderMaxLeverage: 8 }), {}, (d) => {
      applySelection(d, ['0xa', '0xc'].map((address, i) => ({ address, mode: 'ws' as const, rank: i + 1, score: 0.9, metrics: metrics(1_000_000) })), 0);
    });
    svc.setTop(getTrackedWallets(db));
    svc.onAccountValue('0xa', 1_000_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    svc.onAccountValue('0xc', 1_000_000);
    svc.onPositions('0xc', [{ coin: 'BTC', szi: 300 }]);
    await svc.idle();
    const host = (svc as unknown as { watchHost(): Host }).watchHost();
    expect(host.sidelinedCount()).toBe(1);
  });
});

describe('formatCopyReport — veille', () => {
  const base = { day: '2026-12-15', startEquity: 10_000, endEquity: 10_100, startingCapital: 10_000, orderCount: 3, fees: 1, funding: 0, exposure: 500 };
  it('ajoute une ligne quand la veille a eu de l’activité', () => {
    const a = formatCopyReport({ ...base, watch: { count: 4, valider: 2, refuser: 2, net24h: 12.5 } }, 'http://x');
    expect(a.body).toContain('Veille : 4 propositions (2 validées · 2 refusées) · bilan à 24 h +12,50 $');
    expect(formatCopyReport(base, 'http://x').body).not.toContain('Veille');
  });
  it('accorde le pluriel : « 1 proposition », « 0 refusée »', () => {
    const one = formatCopyReport({ ...base, watch: { count: 1, valider: 1, refuser: 0, net24h: null } }, 'http://x');
    expect(one.body).toContain('Veille : 1 proposition (1 validée · 0 refusée) · bilan à 24 h —');
    const two = formatCopyReport({ ...base, watch: { count: 2, valider: 2, refuser: 0, net24h: null } }, 'http://x');
    expect(two.body).toContain('Veille : 2 propositions (2 validées · 0 refusée)');
  });
});
