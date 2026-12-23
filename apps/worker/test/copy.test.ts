import { describe, expect, it, vi } from 'vitest';
import {
  applySelection, getCopyEquity, getCopyMeta, getCopyOverview, getTrackedWallets, loadCopyState, openDb, replacePositions, saveCopyState, setCopyMeta,
} from '@copyledger/core/db';
import { copySchema, type CopyConfig, type GuardsConfig, type SupervisorConfig } from '@copyledger/core/config';
import type { Metrics } from '@copyledger/core/types';
import { insertAdvice, listAdvice } from '@copyledger/core/db';
import { formatMoney, formatSignedMoney } from '@copyledger/core/format';
import type { ClaudeResult, RunClaude } from '../src/claude-runner';
import { CopyService } from '../src/copy';
import { formatCopyReport } from '../src/copy-format';
import { LiveBroker, type ExchangeLike, type LiveBrokerDeps } from '../src/live-broker';
import { ApiRequestError } from '@nktkas/hyperliquid/api/exchange';
import { formatPrice } from '@nktkas/hyperliquid/utils';

/** Règles fixes neutres pour les tests qui ne portent pas sur elles. */
const neutralGuards = { liquidityShare: 1, coinShare: 1, traderMaxDayDrop: 1, traderMaxLeverage: 1e9 };
const makeCfg = (guards: Partial<GuardsConfig> = {}, supervisor: Partial<SupervisorConfig> = {}) => copySchema.parse({
  enabled: true, startingCapital: 10_000, traders: 10, maxLeverage: 5, dailyStopPct: 0.05,
  feeRate: 0.00045, minOrderUsd: 10, rebalanceBand: 0.05, rebalanceIntervalMs: 30_000,
  guards: { ...neutralGuards, ...guards }, supervisor: { mode: 'off', ...supervisor },
});
const cfg = makeCfg();
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 10, 0, 5);
const metrics = (accountValue: number) => ({
  winRate: 0.5, profitFactor: 2, roi30d: 0.1, roiAllTime: 0.2, maxDrawdown: 0.1,
  tradeCount: 20, avgHoldMinutes: 60, accountValue, avgLeverage: 2,
}) as Metrics;
const pos = (coin: string, szi: number) => ({
  coin, szi, entryPx: 1, leverage: 1, positionValue: 0, unrealizedPnl: 0, liquidationPx: null,
});
const book = (mid: number) => ({ bids: [{ px: mid - 1, sz: 1e6 }], asks: [{ px: mid + 1, sz: 1e6 }] });

/** Premier relevé frais de 0xa (valeur perps et positions), pour lever l'attente du démarrage. */
const begin = (svc: CopyService, db: ReturnType<typeof openDb>) => {
  svc.setTop(getTrackedWallets(db));
  svc.onAccountValue('0xa', 1_000_000);
  svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
};

function setup(opts: { cfg?: CopyConfig; runClaude?: RunClaude; store?: ReturnType<typeof openDb>; account?: { id: string; label: string } } = {}) {
  const config = opts.cfg ?? cfg;
  const db = openDb(':memory:');
  applySelection(db, [
    { address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) },
    { address: '0xz', mode: 'poll', rank: 11, score: 0.1, metrics: metrics(1_000_000) },
  ], 0);
  replacePositions(db, '0xa', [pos('BTC', 10)], 0); // 10 BTC × 50 000 = 500 k$, la moitié de son compte
  let now = T0;
  let funding = 0.0001;
  const dispatch = vi.fn(async (_a: unknown) => true);
  const fetchBook = vi.fn(async (coin: string) => book(coin === 'BTC' ? 50_000 : 2_000));
  const fetchMarkets = vi.fn(async () => ({
    markets: { BTC: { szDecimals: 5, maxLeverage: 40 }, ETH: { szDecimals: 4, maxLeverage: 25 } },
    ctxs: { BTC: { funding, oraclePx: 50_000, markPx: 50_000 }, ETH: { funding, oraclePx: 2_000, markPx: 2_000 } },
  }));
  const svc = new CopyService({
    db, cfg: config, dispatch, fetchBook, fetchMarkets, dashboardUrl: 'http://x', log: () => {},
    fetchMids: async () => ({ BTC: 50_000, ETH: 2_000 }), now: () => now, priceTtlMs: 0, runClaude: opts.runClaude,
    store: opts.store, account: opts.account,
  });
  return {
    db, svc, dispatch, fetchBook, fetchMarkets,
    setNow: (t: number) => { now = t; }, setFunding: (f: number) => { funding = f; },
  };
}

const fresher = (db: ReturnType<typeof openDb>, over: Record<string, unknown> = {}) => {
  const dispatch = vi.fn(async (_a: unknown) => true);
  let now = T0 + 60_000;
  const svc = new CopyService({
    db, cfg, dispatch, log: () => {}, dashboardUrl: 'http://x', priceTtlMs: 0,
    fetchBook: async () => book(50_000), fetchMids: async () => ({ BTC: 50_000 }), now: () => now,
    fetchMarkets: async () => ({ markets: { BTC: { szDecimals: 5, maxLeverage: 40 } }, ctxs: {} }),
    ...over,
  } as ConstructorParameters<typeof CopyService>[0]);
  return { svc, dispatch, setNow: (t: number) => { now = t; } };
};

describe('CopyService', () => {
  it('copie les positions déjà ouvertes du top 10 au prorata de son compte', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    await svc.idle();
    const o = getCopyOverview(db, { orderLimit: 10, journalLimit: 10, now: T0 });
    // part 1 000 $, ratio 1/1000 : 0,01 BTC ; le rang 11 n'est pas copié
    expect(o.orders.map((x) => [x.coin, x.sz, x.reason])).toEqual([['BTC', 0.01, 'rééquilibrage']]);
    expect(o.orders[0]!.avgPx).toBe(50_001);
    expect(loadCopyState(db)!.positions).toMatchObject([{ coin: 'BTC', szi: 0.01 }]);
  });

  it('suit un relevé : la valeur perps relevée change la taille, une position fermée est soldée', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.onAccountValue('0xa', 500_000); // ratio 1/500 : cible 0,02 BTC
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: -100 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.02], ['ETH', -0.2]]);
    svc.onPositions('0xa', [{ coin: 'ETH', szi: -100 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['ETH']);
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.reason]).toEqual(['BTC', 'solde']);
  });

  it('un trader sorti du top 10 n’a plus de poids : ses copies sont soldées et c’est journalisé', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    await svc.idle();
    applySelection(db, [{ address: '0xz', mode: 'poll', rank: 1, score: 0.9, metrics: metrics(1_000_000) }], 1);
    begin(svc, db);
    await svc.idle();
    const o = getCopyOverview(db, { orderLimit: 10, journalLimit: 10, now: T0 });
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(o.journal.map((e) => e.kind)).toContain('top10');
  });

  describe('sortie douce (softExit)', () => {
    const soft = { ...cfg, softExit: true };
    const exit0xa = (db: ReturnType<typeof openDb>, svc: CopyService) => {
      applySelection(db, [{ address: '0xz', mode: 'poll', rank: 1, score: 0.9, metrics: metrics(1_000_000) }], 1);
      svc.setTop(getTrackedWallets(db));
    };
    const btc = (db: ReturnType<typeof openDb>) => loadCopyState(db)!.positions.find((p) => p.coin === 'BTC')?.szi ?? 0;

    it('un trader qui sort garde ses copies en cours : rien n’est soldé, c’est journalisé', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      exit0xa(db, svc);
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      expect(svc.retiringAddresses()).toEqual(['0xa']);
      const msgs = getCopyOverview(db, { orderLimit: 0, journalLimit: 10, now: T0 }).journal.filter((e) => e.kind === 'top10').map((e) => e.message);
      expect(msgs.some((m) => m.includes('conservées'))).toBe(true);
    });

    it('il n’augmente plus la copie, mais ses réductions sont suivies', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]); // il double : on ne suit pas
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 5 }]); // il réduit de moitié : on suit
      await svc.idle();
      expect(btc(db)).toBe(0.005);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 5 }, { coin: 'ETH', szi: 50 }]); // nouvelle crypto : ignorée
      await svc.idle();
      expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
    });

    it('quand il a tout fermé, il quitte la copie pour de bon', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      svc.onPositions('0xa', []);
      await svc.idle();
      expect(loadCopyState(db)!.positions).toEqual([]);
      expect(svc.retiringAddresses()).toEqual([]);
      const msgs = getCopyOverview(db, { orderLimit: 0, journalLimit: 10, now: T0 }).journal.map((e) => e.message);
      expect(msgs.some((m) => m.includes('plus aucune position'))).toBe(true);
    });

    it('ses plafonds ne font que baisser : il ferme une crypto puis la rouvre, ou réduit puis remonte, on ne suit pas', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]);
      await svc.idle();
      exit0xa(db, svc);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // ferme l'ETH : soldé
      await svc.idle();
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]); // le rouvre : nouvelle position, ignorée
      await svc.idle();
      expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 5 }, { coin: 'ETH', szi: 100 }]); // réduit le BTC de moitié
      await svc.idle();
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]); // remonte : plafond désormais à 5
      await svc.idle();
      expect(btc(db)).toBe(0.005);
    });

    it('mis de côté par un garde-fou, il sort pour de bon : rien n’est rouvert le lendemain', async () => {
      const { db, svc, setNow } = setup({ cfg: { ...makeCfg({ traderMaxDayDrop: 0.25 }), softExit: true } });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      svc.onAccountValue('0xa', 500_000); // −50 % sur la journée : mis de côté
      await svc.idle();
      expect(btc(db)).toBe(0);
      expect(svc.retiringAddresses()).toEqual([]);
      setNow(T0 + 26 * HOUR); // le lendemain : la liste des traders mis de côté est remise à zéro
      svc.onAccountValue('0xa', 1_000_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      svc.tick();
      await svc.idle();
      expect(btc(db)).toBe(0);
    });

    it('mis de côté puis sorti du top 10 le même jour : pas de sortie douce, rien n’est rouvert le lendemain', async () => {
      const { db, svc, setNow } = setup({ cfg: { ...makeCfg({ traderMaxDayDrop: 0.25 }), softExit: true } });
      begin(svc, db);
      await svc.idle();
      svc.onAccountValue('0xa', 500_000); // −50 % sur la journée : mis de côté, copies soldées
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // relevé suivant : déclenche le rééquilibrage
      await svc.idle();
      expect(btc(db)).toBe(0);
      exit0xa(db, svc); // puis il quitte le top 10 le même jour
      await svc.idle();
      expect(svc.retiringAddresses()).toEqual([]);
      const msgs = getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 }).journal.map((e) => e.message);
      expect(msgs.some((m) => m.includes('conservées'))).toBe(false);
      setNow(T0 + 26 * HOUR); // le lendemain : la mise de côté est levée
      svc.onAccountValue('0xa', 1_000_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      svc.tick();
      await svc.idle();
      expect(btc(db)).toBe(0);
    });

    it('les plafonds de sortie ne portent que sur ce que le compte détient : une position jamais copiée n’est pas « en cours »', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      // 0,1 ETH × ratio 1/1000 = 0,0001 ETH (0,2 $) : sous le minimum d'ordre, jamais copié
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 0.1 }]);
      await svc.idle();
      expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
      exit0xa(db, svc);
      await svc.idle();
      const msgs = getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 }).journal.map((e) => e.message);
      expect(msgs.some((m) => m.includes('ses 1 copie(s) en cours'))).toBe(true);
    });

    it('sa part est figée à sa sortie : si la valeur de son compte baisse, la copie n’augmente pas', async () => {
      const { db, svc } = setup({ cfg: { ...makeCfg({ traderMaxDayDrop: 0.9 }), softExit: true } });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      svc.onAccountValue('0xa', 500_000); // son compte perd la moitié : sans plafond, le ratio doublerait (cible 0,02)
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 5 }]); // ses réductions restent suivies (ratio gelé 1/1000 : 0,005)
      await svc.idle();
      expect(btc(db)).toBe(0.005);
    });

    it('un trader en sortie qui revient dans le top 10 redevient un trader normal', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      applySelection(db, [
        { address: '0xz', mode: 'poll', rank: 1, score: 0.9, metrics: metrics(1_000_000) },
        { address: '0xa', mode: 'ws', rank: 2, score: 0.8, metrics: metrics(1_000_000) },
      ], 2);
      svc.setTop(getTrackedWallets(db));
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
      await svc.idle();
      expect(svc.retiringAddresses()).toEqual([]);
      expect(btc(db)).toBe(0.02);
    });

    it('survit à un redémarrage : le trader en sortie est restauré avec ses plafonds', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      await svc.idle();
      const { svc: fresh } = fresher(db, { cfg: soft });
      expect(fresh.retiringAddresses()).toEqual(['0xa']);
      fresh.setTop(getTrackedWallets(db));
      fresh.onAccountValue('0xa', 1_000_000);
      fresh.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
      await fresh.idle();
      expect(btc(db)).toBe(0.01);
    });

    it('après un redémarrage sans relevé de sa valeur, le sortant garde sa dernière valeur connue : ses copies ne sont pas soldées', async () => {
      const { db, svc } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      svc.onAccountValue('0xa', 1_000_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      await svc.idle();
      expect(btc(db)).toBe(0.01);
      let now = T0 + 60_000;
      const { svc: fresh, dispatch } = fresher(db, { cfg: soft, now: () => now });
      fresh.setTop(getTrackedWallets(db)); // aucun relevé de 0xa depuis le redémarrage
      now += 3 * 60_000; // l'attente de relevés frais (2 min) est écoulée : démarrage sur les valeurs de repli
      fresh.tick();
      await fresh.idle();
      expect(btc(db)).toBe(0.01);
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('solde') }));
    });

    describe('copies gardées : la part du trader, pas le sens net du compte', () => {
      /** 0xa et 0xb dans le top 10, avec les positions données, puis rééquilibrage. */
      const two = async (a: [string, number][], b: [string, number][]) => {
        const s = setup({ cfg: soft });
        applySelection(s.db, [
          { address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) },
          { address: '0xb', mode: 'ws', rank: 2, score: 0.8, metrics: metrics(1_000_000) },
        ], 1);
        const list = (x: [string, number][]) => x.map(([coin, szi]) => ({ coin, szi }));
        s.svc.setTop(getTrackedWallets(s.db));
        for (const [w, x] of [['0xa', a], ['0xb', b]] as const) {
          replacePositions(s.db, w, x.map(([c, z]) => pos(c, z)), 1);
          s.svc.onAccountValue(w, 1_000_000);
          s.svc.onPositions(w, list(x));
        }
        await s.svc.idle();
        return s;
      };
      const exitA = async (db: ReturnType<typeof openDb>, svc: CopyService) => {
        applySelection(db, [{ address: '0xb', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) }], 2);
        svc.setTop(getTrackedWallets(db));
        await svc.idle();
      };
      const held = (db: ReturnType<typeof openDb>, coin: string) => loadCopyState(db)!.positions.find((p) => p.coin === coin)?.szi ?? 0;

      it('un long sort alors qu’un autre est davantage short : sa part reste, le short net n’augmente pas', async () => {
        const { db, svc } = await two([['BTC', 10]], [['BTC', -30]]);
        expect(held(db, 'BTC')).toBe(-0.02);
        await exitA(db, svc);
        expect(svc.retiringAddresses()).toEqual(['0xa']);
        expect(held(db, 'BTC')).toBe(-0.02);
      });

      it('deux parts qui s’annulent : la sortie de l’un n’ouvre pas la position de l’autre', async () => {
        const { db, svc } = await two([['BTC', 10]], [['BTC', -10]]);
        expect(held(db, 'BTC')).toBe(0);
        await exitA(db, svc);
        expect(held(db, 'BTC')).toBe(0);
      });

      it('une position jamais copiée ne s’ouvre pas après la sortie, même si un autre trader a le même sens', async () => {
        const { db, svc, fetchBook } = await two([['BTC', 10]], [['ETH', 100]]);
        expect(held(db, 'ETH')).toBe(0.1);
        fetchBook.mockImplementation(async (coin: string) => {
          if (coin === 'ETH') throw new Error('carnet coupé');
          return book(50_000);
        });
        svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]); // ouvre l'ETH : l'ordre ne passe pas
        await svc.idle();
        expect(held(db, 'ETH')).toBe(0.1);
        await exitA(db, svc);
        fetchBook.mockImplementation(async (coin: string) => book(coin === 'BTC' ? 50_000 : 2_000));
        svc.onPositions('0xb', [{ coin: 'ETH', szi: 100 }]);
        await svc.idle();
        expect(held(db, 'ETH')).toBe(0.1);
        expect(held(db, 'BTC')).toBe(0.01);
      });

      it('après un redémarrage, les parts copiées sont encore connues', async () => {
        const { db } = await two([['BTC', 10]], [['BTC', -30]]);
        const { svc: fresh } = fresher(db, { cfg: soft });
        fresh.setTop(getTrackedWallets(db));
        await exitA(db, fresh); // sortie avant tout rééquilibrage du nouveau processus
        for (const [w, z] of [['0xa', 10], ['0xb', -30]] as const) {
          fresh.onAccountValue(w, 1_000_000);
          fresh.onPositions(w, [{ coin: 'BTC', szi: z }]);
        }
        await fresh.idle();
        expect(fresh.retiringAddresses()).toEqual(['0xa']);
        expect(held(db, 'BTC')).toBe(-0.02);
      });
    });

    it('un trader qui grossit pendant l’envoi des ordres : seule la part vue au calcul compte comme reprise', async () => {
      const { db, svc, fetchBook } = setup({ cfg: soft });
      begin(svc, db);
      await svc.idle();
      fetchBook.mockImplementation(async () => {
        svc.onPositions('0xa', [{ coin: 'BTC', szi: 200 }]); // relevé reçu pendant l'attente du carnet
        fetchBook.mockImplementation(async () => { throw new Error('carnet coupé'); });
        return book(50_000);
      });
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
      await svc.idle();
      expect(btc(db)).toBe(0.02);
      exit0xa(db, svc);
      fetchBook.mockImplementation(async () => book(50_000));
      await svc.idle();
      expect(btc(db)).toBe(0.02);
    });

    it('une copie partielle (liquidité) est gardée à la sortie, à sa taille réelle', async () => {
      const { db, svc, fetchBook } = setup({ cfg: { ...makeCfg({ liquidityShare: 0.1 }), softExit: true } });
      const thin = { bids: [{ px: 49_999, sz: 0.02 }], asks: [{ px: 50_001, sz: 0.02 }] };
      fetchBook.mockImplementation(async () => thin); // 10 % de 0,02 : 0,002 BTC au plus par ordre
      begin(svc, db);
      await svc.idle();
      const partial = btc(db);
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(0.01);
      exit0xa(db, svc);
      await svc.idle();
      expect(svc.retiringAddresses()).toEqual(['0xa']);
      expect(btc(db)).toBeCloseTo(partial, 4);
    });

    describe('durée maximale (softExitMaxDays)', () => {
      const DAY = 24 * HOUR;
      /** Avance l'horloge : le tick relance l'attente de relevés frais, puis les relevés arrivent. */
      const at = async (svc: CopyService, setNow: (t: number) => void, t: number) => {
        setNow(t);
        svc.tick();
        await svc.idle();
        svc.onAccountValue('0xa', 1_000_000);
        svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
        svc.onAccountValue('0xz', 1_000_000);
        svc.onPositions('0xz', []);
        await svc.idle();
      };

      it('au bout de 3 jours par défaut, les copies restantes sont soldées et c’est journalisé', async () => {
        const { db, svc, setNow } = setup({ cfg: soft });
        begin(svc, db);
        await svc.idle();
        exit0xa(db, svc);
        await svc.idle();
        await at(svc, setNow, T0 + 3 * DAY - HOUR);
        expect(btc(db)).toBeGreaterThan(0);
        expect(svc.retiringAddresses()).toEqual(['0xa']);
        await at(svc, setNow, T0 + 3 * DAY);
        expect(btc(db)).toBe(0);
        expect(svc.retiringAddresses()).toEqual([]);
        const msgs = getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 + 3 * DAY }).journal.map((e) => e.message);
        expect(msgs.some((m) => m.includes('fin de sa sortie douce'))).toBe(true);
      });

      it('une sortie enregistrée sans date (avant ce réglage) compte à partir du démarrage, une seule fois', async () => {
        const { db, svc } = setup({ cfg: soft });
        begin(svc, db);
        await svc.idle();
        exit0xa(db, svc);
        await svc.idle();
        const saved = JSON.parse(getCopyMeta(db, 'retiring')!) as { traders: Record<string, { since?: number }> };
        delete saved.traders['0xa']!.since;
        setCopyMeta(db, 'retiring', JSON.stringify(saved));
        const since = () => (JSON.parse(getCopyMeta(db, 'retiring')!) as typeof saved).traders['0xa']!.since;
        fresher(db, { cfg: soft, now: () => T0 + HOUR });
        expect(since()).toBe(T0 + HOUR);
        fresher(db, { cfg: soft, now: () => T0 + 5 * HOUR });
        expect(since()).toBe(T0 + HOUR);
      });
    });

    it('sans softExit, la sortie solde toujours (comportement inchangé)', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      await svc.idle();
      exit0xa(db, svc);
      await svc.idle();
      expect(btc(db)).toBe(0);
      expect(svc.retiringAddresses()).toEqual([]);
    });
  });

  it('après un long arrêt, attend 10 min les relevés frais avant de copier des positions enregistrées la veille', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle(); // photo live à T0, copie à 0,01 BTC
    replacePositions(db, '0xa', [pos('BTC', 20)], 0); // ce que la base garde du trader, périmé après l'arrêt
    let now = T0 + 5 * HOUR;
    const { svc: fresh } = fresher(db, { now: () => now });
    fresh.setTop(getTrackedWallets(db));
    fresh.tick();
    await fresh.idle();
    now = T0 + 5 * HOUR + 3 * 60_000;
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01); // 3 min après : toujours en attente
    now = T0 + 5 * HOUR + 11 * 60_000;
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.02); // délai écoulé : valeurs de repli
  });

  it('au réveil du Mac après une longue veille, reprend l’attente de relevés frais avant tout ordre', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    let now = T0 + 60_000;
    const logs: string[] = [];
    const { svc: live } = fresher(db, { now: () => now, log: (m: string) => logs.push(m) });
    live.setTop(getTrackedWallets(db));
    live.onAccountValue('0xa', 1_000_000);
    live.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    live.tick();
    await live.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    now += 5 * HOUR; // le Mac dormait : le processus reprend sans redémarrer
    live.tick();
    await live.idle();
    expect(logs.some((m) => m.includes('veille'))).toBe(true);
    live.onAccountValue('0xa', 500_000); // valeur fraîche, mais positions pas encore relevées : la cible passerait à 0,02
    live.tick();
    await live.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    live.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // relevé frais : on copie
    await live.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.02);
  });

  describe('prix périmés', () => {
    /** Service démarré, puis réseau coupé : seuls les prix échouent (relevés toutes les 10 s ensuite). */
    const cut = async () => {
      const { db, svc } = setup();
      begin(svc, db);
      await svc.idle();
      let now = T0 + 60_000;
      let down = false;
      const liveTime = () => (JSON.parse(getCopyMeta(db, 'live')!) as { time: number }).time;
      const f = fresher(db, { now: () => now, fetchMids: async () => { if (down) throw new Error('fetch failed'); return { BTC: 50_000 }; } });
      begin(f.svc, db);
      f.svc.tick();
      await f.svc.idle();
      const step = async (until: number, everyMs = 60_000) => {
        while (now < until) { now += everyMs; f.svc.tick(); await f.svc.idle(); }
      };
      return { db, ...f, step, liveTime, start: now, setDown: (d: boolean) => { down = d; } };
    };

    it('au-delà d’une minute sans prix : ni photo, ni ordre', async () => {
      const { db, svc, step, liveTime, start, setDown } = await cut();
      setDown(true);
      await step(start + 5 * 60_000);
      expect(liveTime()).toBeLessThanOrEqual(start + 60_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
      await svc.idle();
      expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    });

    it('après une panne réseau d’une heure ou plus, Mac éveillé, une alerte de reprise part au retour', async () => {
      const { step, start, setDown, dispatch } = await cut();
      setDown(true);
      await step(start + 2 * HOUR);
      expect(dispatch).not.toHaveBeenCalled();
      setDown(false);
      await step(start + 2 * HOUR + 60_000);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('reparti après 2 h') }));
    });

    it('au retour, attend un relevé frais des traders avant tout ordre', async () => {
      const { db, svc, step, start, setDown } = await cut();
      setDown(true);
      await step(start + 20 * 60_000);
      setDown(false);
      svc.onAccountValue('0xa', 500_000); // reçue avant le retour des prix : la cible doublerait
      await step(start + 21 * 60_000);
      expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
      svc.onAccountValue('0xa', 500_000);
      svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      await svc.idle();
      expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.02);
    });
  });

  it('le stop journalier envoie une seule alerte', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    const st = loadCopyState(db)!;
    saveCopyState(db, { ...st, balance: st.balance * 0.9 });
    const { svc: next, dispatch } = fresher(db);
    begin(next, db);
    next.tick();
    await next.idle();
    next.tick();
    await next.idle();
    const stops = dispatch.mock.calls.filter(([a]) => (a as { title: string }).title.includes('Stop journalier'));
    expect(stops).toHaveLength(1);
  });

  describe('perte du jour d’un trader : son gain réel, pas la valeur de son compte', () => {
    const boot = async (value: number, dayPnl: () => Promise<number | null>) => {
      const { db, svc } = setup();
      begin(svc, db);
      await svc.idle();
      const fetchDayPnl = vi.fn(async (_a: string, _since: number) => dayPnl());
      const f = fresher(db, { cfg: makeCfg({ traderMaxDayDrop: 0.25 }), fetchDayPnl });
      f.svc.setTop(getTrackedWallets(db));
      const feed = async (v: number) => {
        f.svc.onAccountValue('0xa', v);
        f.svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
        await f.svc.idle();
      };
      await feed(value);
      const sidelined = () => (JSON.parse(getCopyMeta(db, 'sidelined') ?? '{"reasons":{}}') as { reasons: object }).reasons;
      return { db, fetchDayPnl, feed, sidelined, setNow: f.setNow };
    };

    it('un retrait n’est pas une perte : le trader en gain reste copié', async () => {
      const r = await boot(700_000, async () => 50_000);
      expect(r.sidelined()).toEqual({});
      expect(loadCopyState(r.db)!.positions[0]!.szi).toBeGreaterThan(0);
      expect(r.fetchDayPnl).toHaveBeenCalledWith('0xa', T0); // depuis sa première valeur du jour
    });

    it('une vraie perte écarte toujours', async () => {
      const r = await boot(600_000, async () => -300_000);
      expect(r.sidelined()).toEqual({ '0xa': expect.stringContaining('30 %') });
    });

    it('un retrait, puis une vraie perte plus tard : le gain est relu et le trader écarté', async () => {
      let pnl = 0;
      const r = await boot(700_000, async () => pnl);
      expect(r.sidelined()).toEqual({});
      pnl = -400_000;
      r.setNow(T0 + 7 * 60_000);
      await r.feed(300_000);
      expect(r.sidelined()).toEqual({ '0xa': expect.stringContaining('40 %') });
    });

    it('gain illisible ou absent : le garde-fou s’applique sur la valeur brute', async () => {
      for (const f of [async () => { throw new Error('fetch failed'); }, async () => null]) {
        expect((await boot(700_000, f)).sidelined()).toEqual({ '0xa': expect.stringContaining('30 %') });
      }
    });

    it('sans baisse suspecte, aucun appel n’est fait', async () => {
      const r = await boot(950_000, async () => 0);
      expect(r.fetchDayPnl).not.toHaveBeenCalled();
    });
  });

  describe('alerte de reprise après un trou', () => {
    const resumeAlerts = (dispatch: { mock: { calls: unknown[][] } }) =>
      dispatch.mock.calls.map((c) => c[0] as { title: string; body: string }).filter((a) => a.title.includes('reparti'));

    it('redémarrage après plus d\'une heure d\'arrêt : une alerte avec la durée', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle(); // photo live à T0
      const { dispatch } = fresher(db, { now: () => T0 + 5 * HOUR + 30 * 60_000 });
      const alerts = resumeAlerts(dispatch);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].title).toContain('5 h 30');
      expect(alerts[0].body).toContain('10 min');
    });

    it('redémarrage après un arrêt court : pas d\'alerte', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      const { dispatch } = fresher(db, { now: () => T0 + 5 * 60_000 });
      expect(resumeAlerts(dispatch)).toHaveLength(0);
    });

    it('réveil du Mac après une longue veille : une alerte, une seule', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      let now = T0 + 60_000;
      const { svc: live, dispatch } = fresher(db, { now: () => now });
      live.setTop(getTrackedWallets(db));
      live.tick();
      await live.idle();
      expect(resumeAlerts(dispatch)).toHaveLength(0);
      now += 6 * HOUR;
      live.tick();
      live.tick(); // le tick suivant ne relance pas l'alerte
      await live.idle();
      const alerts = resumeAlerts(dispatch);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].title).toContain('6 h');
    });

    it('une veille de 10 à 59 min relance aussi l\'attente de relevés frais (2 min), sans alerte de reprise', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      let now = T0 + 60_000;
      const logs: string[] = [];
      const { svc: live, dispatch } = fresher(db, { now: () => now, log: (m: string) => logs.push(m) });
      live.setTop(getTrackedWallets(db));
      live.onAccountValue('0xa', 1_000_000);
      live.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
      live.tick();
      await live.idle();
      expect(logs.some((m) => m.includes('reprise après'))).toBe(false);
      now += 25 * 60_000; // le Mac s'est endormi 25 min
      live.tick();
      await live.idle();
      expect(logs.some((m) => m.includes('reprise après 25 min de veille') && m.includes('2 min'))).toBe(true);
      expect(dispatch.mock.calls.map((c) => (c[0] as { title: string }).title).filter((t) => t.includes('reparti'))).toHaveLength(0);
    });

    it('trous courts répétés (Mac qui s’endort, réseau coupé) : une alerte quand ils cumulent 1 h sur 24 h', async () => {
      const { db, svc, dispatch, setNow } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      const gapAlerts = () => dispatch.mock.calls.map((c) => c[0] as { title: string; body: string }).filter((a) => a.title.includes('trous'));
      let t = T0;
      for (const m of [20, 20, 15]) { // 55 min : pas encore
        t += m * 60_000;
        setNow(t);
        svc.tick();
        await svc.idle();
        t += 60_000; // une minute normale entre deux trous
        setNow(t);
        svc.tick();
        await svc.idle();
      }
      expect(gapAlerts()).toHaveLength(0);
      t += 12 * 60_000; // 67 min
      setNow(t);
      svc.tick();
      await svc.idle();
      const alerts = gapAlerts();
      expect(alerts).toHaveLength(1);
      expect(alerts[0].title).toContain('1 h 07');
      expect(alerts[0].body).toContain('4 trous');
      expect(alerts[0].body).toContain('20 min');
    });

    it('les trous courts survivent à un redémarrage, et un arrêt court compte comme un trou', async () => {
      const { db, svc, setNow } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      setNow(T0 + 50 * 60_000); // un trou de 50 min
      svc.tick();
      await svc.idle();
      // redémarrage 15 min après la dernière valorisation : arrêt court, compté comme un trou (65 min au total)
      const { svc: next, dispatch } = fresher(db, { now: () => T0 + 65 * 60_000 });
      next.setTop(getTrackedWallets(db));
      next.tick();
      await next.idle();
      const alerts = dispatch.mock.calls.map((c) => c[0] as { title: string }).filter((a) => a.title.includes('trous'));
      expect(alerts).toHaveLength(1);
    });

    it('un compte supplémentaire n\'alerte pas : une seule alerte pour tout le service', async () => {
      const { db, svc } = setup();
      begin(svc, db);
      svc.tick();
      await svc.idle();
      const { dispatch } = fresher(db, { now: () => T0 + 5 * HOUR, account: { id: '100', label: '100 $' } });
      expect(resumeAlerts(dispatch)).toHaveLength(0);
    });
  });

  it('après un arrêt court, le délai reste de 2 min', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    replacePositions(db, '0xa', [pos('BTC', 20)], 0);
    let now = T0 + 5 * 60_000;
    const { svc: fresh } = fresher(db, { now: () => now });
    fresh.setTop(getTrackedWallets(db));
    now = T0 + 5 * 60_000 + 3 * 60_000;
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.02);
  });

  it('retard : délai entre le fill du trader et notre exécution', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'ETH', T0 + 1_000);
    setNow(T0 + 2_800);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]);
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.lagMs]).toEqual(['ETH', 1_800]);
  });

  it('funding : rien à la première heure vue, puis un paiement par position à l’heure suivante', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 }).costs.funding).toBe(0);
    setNow(T0 + HOUR);
    svc.tick();
    await svc.idle();
    // long 0,01 BTC × 50 000 × 0,0001 = 0,05 $ payés
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 + HOUR }).costs.funding).toBeCloseTo(-0.05);
  });

  it('écrit la photo live : marge, niveau de marge, contributeurs', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    const live = getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 }).live!;
    expect(live.positions[0]).toMatchObject({ coin: 'BTC', markPx: 50_000, value: 500 });
    expect(live.positions[0]!.contributors).toEqual([{ address: '0xa', rank: 1, share: 1 }]);
    expect(live.margin).toBeCloseTo(500 / 40);
    expect(live.marginLevel).toBeCloseTo((live.equity / live.margin) * 100);
    expect(live.traders).toMatchObject([{ address: '0xa', rank: 1, exposure: expect.closeTo(500, 0) }]);
  });

  it('stop journalier à −5 % : plus d’augmentation, journalisé une fois', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    saveCopyState(db, { ...loadCopyState(db)!, balance: 9_000 }); // −10 % sur la journée
    const fresh = new CopyService({
      db, cfg, dispatch: vi.fn(async () => true), log: () => {}, dashboardUrl: 'http://x', priceTtlMs: 0,
      fetchBook: async () => book(50_000), fetchMids: async () => ({ BTC: 50_000 }), now: () => T0 + 60_000,
      fetchMarkets: async () => ({ markets: { BTC: { szDecimals: 5, maxLeverage: 40 } }, ctxs: {} }),
    });
    fresh.setTop(getTrackedWallets(db));
    fresh.onAccountValue('0xa', 1_000_000);
    fresh.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    const kinds = getCopyOverview(db, { orderLimit: 0, journalLimit: 10, now: T0 }).journal.map((e) => e.kind);
    expect(kinds.filter((k) => k === 'stop')).toHaveLength(1);
  });

  it('bilan du jour écoulé, envoyé une seule fois', async () => {
    const { db, svc, setNow, dispatch } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    setNow(Date.UTC(2026, 11, 14, 23, 30)); // 0 h 30 le 15 à Paris
    svc.tick();
    svc.tick();
    await svc.idle();
    // la longue pause simulée entre les deux ticks déclenche aussi l'alerte de reprise : on ne compte que les bilans
    const bilans = dispatch.mock.calls.map((c) => c[0] as { title: string }).filter((a) => !a.title.includes('reparti'));
    expect(bilans).toHaveLength(1);
    expect(bilans[0]!.title).toBe('📒 Copie top 10 — bilan du 14/12');
  });

  it('liquidation : une seule entrée de journal et une seule alerte, clôture réessayée, pas d’augmentation ensuite', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    saveCopyState(db, { ...loadCopyState(db)!, balance: -10_000 });
    let failing = true;
    const { svc: fresh, dispatch } = fresher(db, {
      fetchBook: async () => { if (failing) throw new Error('réseau'); return book(50_000); },
    });
    fresh.tick();
    await fresh.idle();
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions).toHaveLength(1);
    failing = false;
    fresh.tick();
    await fresh.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    fresh.tick();
    await fresh.idle();
    const o = getCopyOverview(db, { orderLimit: 20, journalLimit: 50, now: T0 });
    expect(o.journal.filter((e) => e.kind === 'liquidation')).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(o.orders.filter((x) => x.reason === 'liquidation').map((x) => x.coin)).toEqual(['BTC']);
    // même jour : le trader a toujours sa position, mais on ne ré-augmente pas
    fresh.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await fresh.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
  });

  it('carnet indisponible : entrée « erreur » au journal et aucun ordre', async () => {
    const { db, svc, fetchBook } = setup();
    fetchBook.mockRejectedValue(new Error('coupé'));
    begin(svc, db);
    await svc.idle();
    const o = getCopyOverview(db, { orderLimit: 10, journalLimit: 10, now: T0 });
    expect(o.orders).toEqual([]);
    expect(o.journal.map((e) => e.kind)).toContain('erreur');
  });

  it('exécution partielle : entrée « ordre » au journal', async () => {
    // une augmentation est bornée par la profondeur du carnet ; l'exécution partielle ne survient qu'en réduction
    const { db, svc, fetchBook } = setup();
    begin(svc, db);
    await svc.idle();
    fetchBook.mockResolvedValue({ bids: [{ px: 49_999, sz: 0.004 }], asks: [{ px: 50_001, sz: 1 }] });
    svc.onPositions('0xa', []);
    await svc.idle();
    const o = getCopyOverview(db, { orderLimit: 10, journalLimit: 10, now: T0 });
    expect(o.orders[0]!.sz).toBe(-0.004);
    expect(o.journal.map((e) => e.kind)).toContain('ordre');
  });

  it('retard mesuré aussi sur une sortie (solde)', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 3_000);
    svc.onPositions('0xa', []);
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.reason, last.lagMs]).toEqual(['solde', 2_000]);
  });

  it('retard : un ajustement de dérive (positions du trader inchangées) n\'hérite pas d\'un ancien fill', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000); // fill déjà pris en compte par l'ordre d'ouverture, ou sans effet sur la cible
    setNow(T0 + 2_000);
    svc.onAccountValue('0xa', 500_000); // le ratio double : la cible passe à 0,02 BTC sans aucun mouvement du trader
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // mêmes positions
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', 0.01, null]);
  });

  it('retard : l\'ajustement de dérive ne consomme pas le fill, le vrai mouvement qui suit le mesure', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 2_000);
    svc.onAccountValue('0xa', 500_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // dérive : pas de retard, le fill reste en attente
    await svc.idle();
    setNow(T0 + 4_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]); // le trader a vraiment bougé : cible 0,04 BTC
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', 0.02, 3_000]);
  });

  // Bande de 5 % : sur la copie de 0,01 BTC (500 $), un ordre ne part que pour un écart d'au moins 25 $, soit 0,5 BTC du trader.
  it('retard : un mouvement sous la bande, puis un ordre de dérive, n\'a pas de retard', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 2_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.3 }]); // +3 % : écart de 15 $, pas d'ordre
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders).toHaveLength(1);
    setNow(T0 + 3_000);
    svc.onAccountValue('0xa', 900_000); // dérive : cible 10,3 / 900 ≈ 0,01144 BTC, écart ≈ 72 $
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.3 }]);
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', 0.00144, null]);
  });

  it('retard : un mouvement d\'au moins la bande est mesuré', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 2_500);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.6 }]); // +6 % (5,7 % de la nouvelle taille)
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', 0.0006, 1_500]);
  });

  it('retard : plusieurs petits pas qui atteignent ensemble la bande sont mesurés depuis le dernier fill', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 2_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.3 }]); // +3 % : pas d'ordre
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 5_000);
    setNow(T0 + 6_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.6 }]); // +6 % depuis le dernier ordre : ordre
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', 0.0006, 1_000]);
  });

  it('retard : un ordre solde le cumul, un petit pas qui suit repart de zéro', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    setNow(T0 + 2_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.3 }]); // +3 % : pas d'ordre
    await svc.idle();
    svc.onAccountValue('0xa', 900_000); // dérive : ordre sans retard, qui solde les +3 %
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.3 }]);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 5_000);
    setNow(T0 + 6_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.6 }]); // +2,9 % depuis cet ordre : sous la bande
    svc.onAccountValue('0xa', 800_000); // nouvelle dérive qui fait partir un ordre
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10.6 }]);
    await svc.idle();
    const orders = getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders;
    expect(orders).toHaveLength(3);
    expect(orders[0]!.lagMs).toBeNull();
  });

  it('retard : un retournement de position est toujours mesuré', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'BTC', T0 + 1_000);
    setNow(T0 + 2_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: -10 }]);
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.sz, last.lagMs]).toEqual(['BTC', -0.02, 1_000]);
  });

  it('fill périmé (> 5 min) : pas de retard', async () => {
    const { db, svc, setNow } = setup();
    begin(svc, db);
    await svc.idle();
    svc.onFill('0xa', 'ETH', T0 + 1_000);
    setNow(T0 + 6 * 60_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]);
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect([last.coin, last.lagMs]).toEqual(['ETH', null]);
  });

  it('funding : relevé frais en échec, rien n’est payé et l’heure n’avance pas', async () => {
    const { db, svc, setNow, fetchMarkets } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    fetchMarkets.mockRejectedValue(new Error('coupé'));
    setNow(T0 + HOUR);
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 + HOUR }).costs.funding).toBe(0);
    fetchMarkets.mockResolvedValue({
      markets: { BTC: { szDecimals: 5, maxLeverage: 40 } },
      ctxs: { BTC: { funding: 0.0001, oraclePx: 50_000, markPx: 50_000 } },
    } as never);
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 + HOUR }).costs.funding).toBeCloseTo(-0.05);
  });

  it('stop journalier verrouillé : pas d’augmentation après un retour à −4 %, reprise le lendemain', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    const base = loadCopyState(db)!;
    const open = (balance: number, at: number) => {
      saveCopyState(db, { ...loadCopyState(db)!, balance });
      const { svc: f } = fresher(db, { now: () => at });
      f.setTop(getTrackedWallets(db));
      f.onAccountValue('0xa', 1_000_000);
      f.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
      f.tick();
      return f;
    };
    const drop = open(base.balance - 600, T0 + 60_000); // −6 %
    await drop.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    const back = open(base.balance - 400, T0 + 120_000); // revenu à −4 %
    await back.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    const kinds = getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 }).journal.map((e) => e.kind);
    expect(kinds.filter((k) => k === 'stop')).toHaveLength(1);
    const next = open(base.balance - 400, Date.UTC(2026, 11, 15, 12)); // lendemain à Paris
    await next.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBeGreaterThan(0.01);
  });

  it('liquidation en cours à minuit : toujours en pause d’augmentation', async () => {
    const { db, svc } = setup();
    begin(svc, db);
    svc.tick();
    await svc.idle();
    setCopyMeta(db, 'liquidating', '1');
    const { svc: f } = fresher(db, { now: () => Date.UTC(2026, 11, 15, 12) });
    f.setTop(getTrackedWallets(db));
    f.onAccountValue('0xa', 1_000_000);
    f.onPositions('0xa', [{ coin: 'BTC', szi: 20 }]);
    await f.idle();
    expect(loadCopyState(db)!.positions.reduce((n, p) => n + Math.abs(p.szi), 0)).toBeLessThanOrEqual(0.01);
  });

  it('démarrage : aucun ordre avant les relevés frais, puis ordres quand tous sont arrivés', async () => {
    const { db, svc } = setup();
    svc.setTop(getTrackedWallets(db));
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders).toEqual([]);
    svc.onAccountValue('0xa', 1_000_000);
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders).toEqual([]);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders).toHaveLength(1);
  });

  it('démarrage : après 2 min sans relevé, on copie avec les valeurs de repli', async () => {
    const { db, svc, setNow } = setup();
    svc.setTop(getTrackedWallets(db));
    await svc.idle();
    setNow(T0 + 120_000);
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 10, journalLimit: 0, now: T0 }).orders).toHaveLength(1);
  });

  it('prix indisponibles : valorisation ignorée, ni point d’équité ni photo live', async () => {
    const { db } = setup();
    const msgs: string[] = [];
    const { svc } = fresher(db, { fetchMids: async () => { throw new Error('coupé'); }, log: (m: string) => msgs.push(m) });
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 }).live).toBeNull();
    expect(msgs.some((m) => m.includes('valorisation ignorée'))).toBe(true);
  });

  it('formatCopyReport : pas d’Infinity ni de NaN si l’équité de départ est nulle', () => {
    const a = formatCopyReport({
      day: '2026-12-14', startEquity: 0, endEquity: 0, startingCapital: 10_000,
      orderCount: 1, fees: 0, funding: 0, exposure: 0,
    }, 'http://x');
    expect(a.body).not.toMatch(/Infinity|NaN/);
    expect(a.body).toContain('—');
  });

  it('formatCopyReport', () => {
    const a = formatCopyReport({
      day: '2026-12-14', startEquity: 10_000, endEquity: 10_250, startingCapital: 10_000,
      orderCount: 12, fees: 4.5, funding: -1.2, exposure: 20_500,
    }, 'http://x');
    expect(a.body).toContain('+2,5 %');
    expect(a.body).toContain('12 ordres');
    expect(a.body).toContain('http://x/copie');
  });
});

describe('CopyService — garde-fous', () => {
  const journalOf = (db: ReturnType<typeof openDb>) =>
    getCopyOverview(db, { orderLimit: 0, journalLimit: 50, now: T0 }).journal;

  it('liquidité : une augmentation prend au plus 10 % de la profondeur du carnet à ±1 %', async () => {
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    fetchBook.mockImplementation(async () => ({ bids: [{ px: 49_999, sz: 1e6 }], asks: [{ px: 50_001, sz: 0.01 }, { px: 52_000, sz: 1e6 }] }));
    begin(svc, db);
    await svc.idle();
    // profondeur 500 $ à ±1 % : 50 $ au plus, soit 0,001 BTC (cible 0,01)
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.001]]);
    expect(journalOf(db).find((e) => e.kind === 'garde-fou')!.message).toContain('BTC : augmentation ramenée à');
  });

  it('liquidité : une réduction n’est jamais limitée', async () => {
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    begin(svc, db);
    await svc.idle();
    fetchBook.mockImplementation(async () => ({ bids: [{ px: 49_999, sz: 0.001 }, { px: 49_000, sz: 1e6 }], asks: [{ px: 50_001, sz: 1e6 }] }));
    svc.onPositions('0xa', []);
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
  });

  it('plafond par crypto : la cible est ramenée à 30 % de l’exposition maximale', async () => {
    const { db, svc } = setup({ cfg: makeCfg({ coinShare: 0.02 }) }); // 0,02 × 5 × 10 000 = 1 000 $
    begin(svc, db);
    svc.onAccountValue('0xa', 100_000); // cible 0,1 BTC = 5 000 $
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.02]]);
    expect(journalOf(db).some((e) => e.message.startsWith('BTC : cible plafonnée à 1'))).toBe(true);
  });

  it('plafond net : la cible short est ramenée à 1× l’équité, journalisée', async () => {
    const { db, svc } = setup({ cfg: makeCfg({ maxNetLeverage: 1 }) }); // 1 × 10 000 = 10 000 $ net au plus
    begin(svc, db);
    svc.onAccountValue('0xa', 100_000); // cible 0,4 BTC = 20 000 $ short sans plafond
    svc.onPositions('0xa', [{ coin: 'BTC', szi: -40 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', -0.2]]);
    expect(journalOf(db).some((e) => e.message.startsWith('exposition nette plafonnée à 1,0×'))).toBe(true);
  });

  it('sans plafond net configuré, la cible n’est pas touchée', async () => {
    const { db, svc } = setup({ cfg: makeCfg({}) });
    begin(svc, db);
    svc.onAccountValue('0xa', 100_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: -40 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', -0.4]]);
    expect(journalOf(db).some((e) => e.message.startsWith('exposition nette'))).toBe(false);
  });

  it('trader mis de côté jusqu’au lendemain après une perte de 25 % de son compte perps', async () => {
    const { db, svc, setNow } = setup({ cfg: makeCfg({ traderMaxDayDrop: 0.25 }) });
    begin(svc, db);
    await svc.idle();
    svc.onAccountValue('0xa', 700_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(journalOf(db).some((e) => e.kind === 'garde-fou'
      && e.message.includes('mis de côté jusqu\'à demain : compte perps en baisse de 30 % depuis le début du jour'))).toBe(true);
    svc.tick();
    await svc.idle();
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 0, now: T0 }).live!.traders[0]!.sidelined)
      .toContain('baisse de 30 %');
    setNow(T0 + 24 * HOUR);
    svc.onAccountValue('0xa', 700_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
  });

  it('trader mis de côté au-delà d’un levier effectif de 15', async () => {
    const { db, svc } = setup({ cfg: makeCfg({ traderMaxLeverage: 15 }) });
    begin(svc, db);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 400 }]); // 20 M$ sur 1 M$
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(journalOf(db).some((e) => e.message.includes('levier effectif de 20,0×'))).toBe(true);
  });
});

describe('CopyService — garde-fous, compléments', () => {
  // Un seul trader copié, 40 BTC sur un compte de 1 M$ : cible 0,4 BTC (20 000 $) pour 10 000 $ d'équité.
  const oneTrader = copySchema.parse({ ...makeCfg(), traders: 1 });
  const lowLeverage = (fetchMarkets: ReturnType<typeof setup>['fetchMarkets'], maxLeverage: number) =>
    fetchMarkets.mockResolvedValue({
      markets: { BTC: { szDecimals: 5, maxLeverage }, ETH: { szDecimals: 4, maxLeverage: 25 } },
      ctxs: { BTC: { funding: 0, oraclePx: 50_000, markPx: 50_000 }, ETH: { funding: 0, oraclePx: 2_000, markPx: 2_000 } },
    });
  const start40 = (svc: CopyService, db: ReturnType<typeof openDb>) => {
    svc.setTop(getTrackedWallets(db));
    svc.onAccountValue('0xa', 1_000_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 40 }]);
  };

  it('marge libre : au levier 1, l’ouverture est ramenée à ce que couvre la marge libre, frais compris', async () => {
    const { db, svc, fetchMarkets } = setup({ cfg: oneTrader });
    lowLeverage(fetchMarkets, 1);
    start40(svc, db);
    await svc.idle();
    const btc = loadCopyState(db)!.positions.find((p) => p.coin === 'BTC')!.szi;
    // 10 000 $ ÷ (50 000 × (1 + 0,00045)) ≈ 0,19991 BTC, sous les 0,4 BTC visés
    expect(btc).toBeGreaterThan(0.199);
    expect(btc).toBeLessThan(0.2);
    expect(journalOf(db).find((e) => e.kind === 'garde-fou' && e.message.includes('marge libre'))!.message)
      .toContain('BTC : marge libre insuffisante, ouverture ramenée à');
  });

  it('marge libre : la marge libérée par une réduction du même rééquilibrage sert à l’ouverture suivante', async () => {
    const { db, svc, fetchMarkets } = setup({ cfg: oneTrader });
    lowLeverage(fetchMarkets, 1);
    saveCopyState(db, { balance: 10_000, positions: [{ coin: 'ETH', szi: 5, entryPx: 2_000, openedAt: T0, funding: 0 }], today: null, previousDay: null });
    fetchMarkets.mockResolvedValue({
      markets: { BTC: { szDecimals: 5, maxLeverage: 1 }, ETH: { szDecimals: 4, maxLeverage: 1 } },
      ctxs: { BTC: { funding: 0, oraclePx: 50_000, markPx: 50_000 }, ETH: { funding: 0, oraclePx: 2_000, markPx: 2_000 } },
    });
    const fresh = new CopyService({
      db, cfg: oneTrader, dispatch: vi.fn(async () => true), fetchBook: async (c: string) => book(c === 'BTC' ? 50_000 : 2_000),
      fetchMarkets, dashboardUrl: 'http://x', log: () => {}, fetchMids: async () => ({ BTC: 50_000, ETH: 2_000 }),
      now: () => T0, priceTtlMs: 0,
    });
    // ETH 5 × 2 000 = 10 000 $ de marge au levier 1 : marge libre nulle. 0xa n'a que du BTC, donc l'ETH est soldé
    // (la réduction passe), puis le BTC s'ouvre avec la marge libérée.
    start40(fresh, db);
    await fresh.idle();
    const positions = loadCopyState(db)!.positions;
    expect(positions.find((p) => p.coin === 'ETH')).toBeUndefined();
    const btc = positions.find((p) => p.coin === 'BTC')?.szi ?? 0;
    expect(btc).toBeGreaterThan(0.19);
    expect(btc).toBeLessThan(0.2);
  });

  it('marge libre : au levier 40, rien ne change (la marge n’est pas le facteur limitant)', async () => {
    const { db, svc } = setup({ cfg: oneTrader });
    start40(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions.find((p) => p.coin === 'BTC')!.szi).toBeCloseTo(0.4, 5);
    expect(journalOf(db).some((e) => e.message.includes('marge libre'))).toBe(false);
  });

  const journalOf = (db: ReturnType<typeof openDb>) =>
    getCopyOverview(db, { orderLimit: 0, journalLimit: 50, now: T0 }).journal;
  const liqLines = (db: ReturnType<typeof openDb>) =>
    journalOf(db).filter((e) => e.kind === 'garde-fou' && e.message.includes('augmentation ramenée'));

  it('liquidité : plafonné sur la quantité de la bande, pas sur sa valeur au prix moyen', async () => {
    // asks dans la bande ±1 % (50 000 → 50 500) : 0,0001 à 50 001 et 0,0123 à 50 450, soit 0,0124 BTC ;
    // 10 % = 0,00124. Avec l'ancienne formule (10 % × 625,54 $ / 50 000) : 0,00125.
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    fetchBook.mockImplementation(async () => ({
      bids: [{ px: 49_999, sz: 1e6 }],
      asks: [{ px: 50_001, sz: 0.0001 }, { px: 50_450, sz: 0.0123 }, { px: 55_000, sz: 1e6 }],
    }));
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.00124]]);
    expect(liqLines(db)[0]!.message).toContain(`augmentation ramenée à ${formatMoney(0.00124 * 50_000)}`);
  });

  it('liquidité : pas de ligne « garde-fou » si l’ordre est abandonné sous le minimum', async () => {
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    fetchBook.mockImplementation(async () => ({
      bids: [{ px: 49_999, sz: 1e6 }], asks: [{ px: 50_001, sz: 0.0001 }, { px: 55_000, sz: 1e6 }],
    })); // 0,00001 BTC = 0,50 $, sous le minimum de 10 $
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(liqLines(db)).toEqual([]);
  });

  it('bascule long → short sur carnet mince : la partie qui ferme part en entier, seule celle qui ouvre est limitée', async () => {
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    // seulement 0,001 BTC à l'achat côté vente à ±1 % : l'ouverture est limitée à 0,0001 BTC
    fetchBook.mockImplementation(async () => ({
      bids: [{ px: 49_999, sz: 0.001 }, { px: 45_000, sz: 1e6 }], asks: [{ px: 50_001, sz: 1e6 }],
    }));
    svc.onPositions('0xa', [{ coin: 'BTC', szi: -10 }]); // cible −0,01 : ordre de −0,02 = fermer 0,01 + ouvrir 0,01
    await svc.idle();
    const last = getCopyOverview(db, { orderLimit: 1, journalLimit: 0, now: T0 }).orders[0]!;
    expect(last.sz).toBeCloseTo(-0.0101, 8); // fermeture entière (0,01) + ouverture limitée (0,0001)
    expect(loadCopyState(db)!.positions[0]!.szi).toBeCloseTo(-0.0001, 8);
  });

  it('liquidité : pas de « ramenée à 0,00 $ » quand seule la fermeture part', async () => {
    const { db, svc, fetchBook } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    begin(svc, db);
    await svc.idle();
    // 10 % de 0,00005 BTC = 0,000005, tronqué à 0 : la fermeture part, l'ouverture non
    fetchBook.mockImplementation(async () => ({
      bids: [{ px: 49_999, sz: 0.00005 }, { px: 45_000, sz: 1e6 }], asks: [{ px: 50_001, sz: 1e6 }],
    }));
    svc.onPositions('0xa', [{ coin: 'BTC', szi: -10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(liqLines(db)).toEqual([]);
  });

  it('persistance : un second service relit les traders mis de côté du jour', async () => {
    const guarded = makeCfg({ traderMaxDayDrop: 0.25 });
    const { db, svc } = setup({ cfg: guarded });
    begin(svc, db);
    await svc.idle();
    svc.onAccountValue('0xa', 700_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    const { svc: second } = fresher(db, { cfg: guarded });
    second.setTop(getTrackedWallets(db));
    second.onAccountValue('0xa', 1_000_000); // remonté, mais toujours de côté jusqu'à demain
    second.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await second.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
  });

  it('persistance : un second service relit la valeur de départ du jour des traders', async () => {
    const guarded = makeCfg({ traderMaxDayDrop: 0.25 });
    const { db, svc } = setup({ cfg: guarded });
    begin(svc, db); // départ du jour : 1 000 000
    await svc.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBe(0.01);
    const { svc: second } = fresher(db, { cfg: guarded });
    second.setTop(getTrackedWallets(db));
    second.onAccountValue('0xa', 700_000); // −30 % par rapport au départ relu
    second.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await second.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(journalOf(db).some((e) => e.message.includes('compte perps en baisse de 30 %'))).toBe(true);
  });

  it('une valeur null stockée pour « sidelined » ne fait pas planter le service', async () => {
    const { db } = setup();
    setCopyMeta(db, 'sidelined', 'null');
    setCopyMeta(db, 'traderDayStart', '3');
    const { svc: second } = fresher(db);
    begin(second, db);
    await second.idle();
    expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
  });

  it('un « sidelined » sans « reasons » ou un « traderDayStart » sans « values » retombe sur le défaut', async () => {
    const { db } = setup();
    setCopyMeta(db, 'sidelined', '{"day":"2026-12-14"}');
    setCopyMeta(db, 'traderDayStart', '{"day":"2026-12-14"}');
    const { svc: second } = fresher(db);
    begin(second, db);
    await second.idle();
    expect(loadCopyState(db)!.positions.map((p) => p.coin)).toEqual(['BTC']);
  });

  it('dédoublonnage horaire : deux rééquilibrages dans l’heure, une seule ligne « garde-fou » par crypto et règle', async () => {
    const { db, svc, fetchBook, setNow } = setup({ cfg: makeCfg({ liquidityShare: 0.1 }) });
    fetchBook.mockImplementation(async () => ({
      bids: [{ px: 49_999, sz: 1e6 }], asks: [{ px: 50_001, sz: 0.01 }, { px: 55_000, sz: 1e6 }],
    }));
    begin(svc, db);
    await svc.idle();
    setNow(T0 + 10 * 60_000);
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(loadCopyState(db)!.positions[0]!.szi).toBeCloseTo(0.002, 8); // deux ordres de 0,001 sont partis
    expect(liqLines(db)).toHaveLength(1);
    setNow(T0 + HOUR + 60_000); // une heure plus tard, la ligne revient
    svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await svc.idle();
    expect(liqLines(db)).toHaveLength(2);
  });
});

describe('CopyService — agent superviseur', () => {
  const fake = (decision: string, facteur = 1) => vi.fn(async (): Promise<ClaudeResult> =>
    ({ ok: true, output: { decision, facteur, raison: 'motif de test' }, durationMs: 5 }));

  it('observation : l’ordre part tout de suite, l’avis est demandé et enregistré', async () => {
    const run = fake('ignorer', 0);
    const { db, svc } = setup({ cfg: makeCfg({}, { mode: 'observation' }), runClaude: run });
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.01]]);
    expect(run).toHaveBeenCalledTimes(1);
    const prompt = (run.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt;
    expect(prompt).toContain('sur BTC');
    expect(prompt).toContain('- #1 : part 100 %');
    expect(listAdvice(db, 10)[0]).toMatchObject({ coin: 'BTC', sz: 0.01, refPx: 50_000, decision: 'ignorer', mode: 'observation' });
  });

  it('actif : « ignorer » empêche l’ouverture et l’écrit au journal', async () => {
    const { db, svc } = setup({ cfg: makeCfg({}, { mode: 'actif' }), runClaude: fake('ignorer', 0) });
    begin(svc, db);
    await svc.idle();
    svc.tick();
    await svc.idle();
    expect(loadCopyState(db)!.positions).toEqual([]);
    expect(getCopyOverview(db, { orderLimit: 0, journalLimit: 20, now: T0 }).journal
      .some((e) => e.kind === 'agent' && e.message === 'Agent : ignorer BTC long — motif de test')).toBe(true);
  });

  it('actif : « copier » retient l’ordre le temps de l’avis, puis il part', async () => {
    let release!: () => void;
    const run = vi.fn((): Promise<ClaudeResult> => new Promise((resolve) => {
      release = () => resolve({ ok: true, output: { decision: 'copier', facteur: 1, raison: 'motif de test' }, durationMs: 5 });
    }));
    const { db, svc } = setup({ cfg: makeCfg({}, { mode: 'actif' }), runClaude: run });
    begin(svc, db);
    await (svc as unknown as { chain: Promise<void> }).chain; // premier rééquilibrage, sans attendre l'avis
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(loadCopyState(db)?.positions ?? []).toEqual([]);
    release();
    await svc.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.01]]);
  });

  it('mode off : aucun appel même avec un lanceur', async () => {
    const run = fake('copier');
    const { db, svc } = setup({ cfg: makeCfg({}, { mode: 'off' }), runClaude: run });
    begin(svc, db);
    await svc.idle();
    expect(run).not.toHaveBeenCalled();
  });

  it('relève le prix une heure après l’avis', async () => {
    const { db, svc, setNow } = setup({ cfg: makeCfg({}, { mode: 'observation' }), runClaude: fake('copier') });
    begin(svc, db);
    await svc.idle();
    setNow(T0 + HOUR + 1_000);
    svc.tick();
    await svc.idle();
    expect(listAdvice(db, 1)[0]!.px1h).toBe(50_000);
  });

  it('actif : « réduire » limite l’ordre ouvert au facteur', async () => {
    const { db, svc } = setup({ cfg: makeCfg({}, { mode: 'actif' }), runClaude: fake('réduire', 0.5) });
    begin(svc, db);
    await svc.idle();
    expect(loadCopyState(db)!.positions.map((p) => [p.coin, p.szi])).toEqual([['BTC', 0.005]]);
  });

  it('bilan du jour : seuls les avis du mode configuré sont comptés', async () => {
    const { db, svc, setNow, dispatch } = setup({ cfg: makeCfg({}, { mode: 'actif' }), runClaude: fake('copier') });
    for (let i = 0; i < 5; i += 1) {
      insertAdvice(db, {
        time: T0 + 1_000 + i, coin: 'ETH', sz: 0.1, valueUsd: 200, refPx: 2_000, decision: 'ignorer', factor: 0,
        reason: 'r', failure: null, durationMs: 100, mode: 'observation', px1h: null, px24h: null,
      });
    }
    begin(svc, db);
    svc.tick();
    await svc.idle();
    setNow(Date.UTC(2026, 11, 14, 23, 30));
    svc.tick();
    svc.tick();
    await svc.idle();
    const bilan = dispatch.mock.calls.map((c) => c[0] as { title: string; body: string }).find((a) => !a.title.includes('reparti'))!;
    expect(bilan.body).toContain('Agent : 1 avis (1 copier · 0 réduire · 0 ignorer)');
  });

  it('formatCopyReport : ligne de l’agent', () => {
    const a = formatCopyReport({
      day: '2026-12-14', startEquity: 10_000, endEquity: 10_100, startingCapital: 10_000, orderCount: 3,
      fees: 1, funding: 0, exposure: 20_000, advice: { count: 4, byDecision: { copier: 3, réduire: 0, ignorer: 1 }, net24h: 12.5 },
    }, 'http://x');
    expect(a.body).toContain(`Agent : 4 avis (3 copier · 0 réduire · 1 ignorer) · bilan cumulé des vetos à 24 h ${formatSignedMoney(12.5)}`);
  });
});

describe('CopyService — comptes supplémentaires', () => {
  const cfg100 = copySchema.parse({ ...cfg, startingCapital: 100 });
  const account = { id: '100', label: '100 $' };

  it('agent d’un compte supplémentaire : ses avis vont dans la base du compte, pas dans la base commune', async () => {
    const run = vi.fn(async (): Promise<ClaudeResult> =>
      ({ ok: true, output: { decision: 'copier', facteur: 1, raison: 'motif de test' }, durationMs: 5 }));
    const store = openDb(':memory:');
    const { db, svc } = setup({
      cfg: makeCfg({}, { mode: 'observation', minOrderUsd: 20 }), runClaude: run, store, account,
    });
    begin(svc, db);
    await svc.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(listAdvice(store, 10)).toHaveLength(1);
    expect(listAdvice(db, 10)).toHaveLength(0);
  });

  it('deux services sur la même base de suivi : chacun écrit dans son propre stockage', async () => {
    const main = setup();
    const store = openDb(':memory:');
    const second = new CopyService({
      db: main.db, store, cfg: cfg100, account, dispatch: main.dispatch, fetchBook: main.fetchBook,
      fetchMarkets: main.fetchMarkets, dashboardUrl: 'http://x', log: () => {},
      fetchMids: async () => ({ BTC: 50_000, ETH: 2_000 }), now: () => T0, priceTtlMs: 0,
    });
    for (const s of [main.svc, second]) {
      s.setTop(getTrackedWallets(main.db));
      s.onAccountValue('0xa', 1_000_000);
      s.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    }
    await main.svc.idle();
    await second.idle();
    expect(loadCopyState(main.db)!.balance).toBeLessThan(10_001);
    expect(loadCopyState(store)!.balance).toBe(100);
    expect(loadCopyState(main.db)!.positions.map((p) => p.szi)).toEqual([0.01]);
    // 100 $ : cible 0,0001 BTC (5 $), sous le minimum de 10 $ : aucune position
    expect(loadCopyState(store)!.positions).toEqual([]);
    expect(getCopyOverview(main.db, { orderLimit: 10, journalLimit: 10, now: T0 }).orders).toHaveLength(1);
    expect(getCopyOverview(store, { orderLimit: 10, journalLimit: 10, now: T0 }).orders).toHaveLength(0);
  });

  it('100 $ : une cible sous 10 $ n’est pas ouverte, une cible au-dessus l’est', async () => {
    const small = setup({ cfg: cfg100, store: openDb(':memory:'), account });
    begin(small.svc, small.db); // 5 $ de cible
    await small.svc.idle();
    expect(getCopyOverview(small.db, { orderLimit: 5, journalLimit: 0, now: T0 }).orders).toEqual([]);
    const bigStore = openDb(':memory:');
    const big = { ...setup({ cfg: cfg100, store: bigStore, account }), store: bigStore };
    big.svc.setTop(getTrackedWallets(big.db));
    big.svc.onAccountValue('0xa', 1_000_000);
    big.svc.onPositions('0xa', [{ coin: 'BTC', szi: 30 }]); // 15 $ de cible
    await big.svc.idle();
    expect(loadCopyState(big.db)).toBeNull(); // rien dans la base principale
    expect(getCopyOverview(big.store, { orderLimit: 5, journalLimit: 0, now: T0 }).orders.map((o) => o.coin)).toEqual(['BTC']);
  });

  it('multiplicateur de levier : la part de chaque trader est multipliée, le plafond d\'exposition reste la limite', async () => {
    const run = async (c: CopyConfig) => {
      const store = openDb(':memory:');
      const s = setup({ cfg: c, store, account });
      begin(s.svc, s.db);
      await s.svc.idle();
      return loadCopyState(store)!.positions.find((p) => p.coin === 'BTC')?.szi;
    };
    expect(await run(cfg)).toBe(0.01);                                              // ×1 : 1 000 $ de part, ratio 1/1000
    expect(await run(copySchema.parse({ ...cfg, leverageMultiplier: 2 }))).toBe(0.02);
    // ×400 : 4 BTC voulus (200 000 $), ramenés par le plafond de 5× l'équité (50 000 $) à 1 BTC
    expect(await run(copySchema.parse({ ...cfg, leverageMultiplier: 400 }))).toBe(1);
  });

  it('liquidation d’un compte étiqueté : titre et lien du compte', async () => {
    const store = openDb(':memory:');
    const a = setup({ cfg: cfg100, store, account });
    a.svc.setTop(getTrackedWallets(a.db));
    a.svc.onAccountValue('0xa', 1_000_000);
    a.svc.onPositions('0xa', [{ coin: 'BTC', szi: 30 }]);
    a.svc.tick();
    await a.svc.idle();
    saveCopyState(store, { ...loadCopyState(store)!, balance: -100 });
    const { svc: fresh, dispatch } = fresher(store, { db: a.db, store, cfg: cfg100, account });
    fresh.tick();
    await fresh.idle();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ title: '💥 Copie 100 $ liquidée' });
    expect((dispatch.mock.calls[0]![0] as { body: string }).body).toContain('http://x/copie?compte=100');
  });

  it('formatCopyReport avec compte : titre étiqueté et lien du compte', () => {
    const r = {
      day: '2026-12-14', startEquity: 100, endEquity: 102, startingCapital: 100,
      orderCount: 2, fees: 0.1, funding: 0, exposure: 50,
    };
    const a = formatCopyReport(r, 'http://x', { id: '100', label: '100 $' });
    expect(a.title).toBe('📒 Copie top 10 · 100 $ — bilan du 14/12');
    expect(a.body).toContain('→ http://x/copie?compte=100');
    const main = formatCopyReport(r, 'http://x');
    expect(main.title).toBe('📒 Copie top 10 — bilan du 14/12');
    expect(main.body.endsWith('→ http://x/copie')).toBe(true);
  });
});

describe('CopyService — compte réel', () => {
  const cfg100 = copySchema.parse({ ...cfg, startingCapital: 100 });
  const account = { id: 'reel', label: 'réel' };
  type State = { positions: { coin: string; szi: number; entryPx: number }[]; accountValue: number | null };
  const filled = (totalSz: string, avgPx: string) => ({
    status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz, avgPx, oid: 1 } }] } },
  });

  function liveSetup(opts: { mode: 'blanc' | 'reel'; state?: State; order?: ExchangeLike['order']; venue?: LiveBrokerDeps['venue'] }) {
    const db = openDb(':memory:');
    applySelection(db, [{ address: '0xa', mode: 'ws', rank: 1, score: 0.9, metrics: metrics(1_000_000) }], 0);
    replacePositions(db, '0xa', [pos('BTC', 10)], 0);
    const store = openDb(':memory:');
    let now = T0;
    let state: State = opts.state ?? { positions: [], accountValue: 1_000 };
    let failing = false;
    const fetchState = vi.fn(async (_a: string) => { if (failing) throw new Error('réseau'); return state; });
    const exchange = {
      order: vi.fn(opts.order ?? (async () => filled('0.0005', '50010'))),
      updateLeverage: vi.fn(async (_p: { asset: number; isCross: boolean; leverage: number }) => ({ status: 'ok' })),
    };
    const broker = new LiveBroker({ address: '0xme', exchange, fetchState, ...(opts.venue ? { venue: opts.venue } : {}) });
    const dispatch = vi.fn(async (_a: unknown) => true);
    const svc = new CopyService({
      db, store, cfg: cfg100, account, dispatch, dashboardUrl: 'http://x', log: () => {}, priceTtlMs: 0, now: () => now,
      fetchBook: async (coin: string) => book(coin === 'BTC' ? 50_000 : 2_000),
      fetchMids: async () => ({ BTC: 50_000, ETH: 2_000 }),
      fetchMarkets: async () => ({
        markets: { BTC: { szDecimals: 5, maxLeverage: 40, asset: 0 }, ETH: { szDecimals: 4, maxLeverage: 25, asset: 1 } },
        ctxs: { BTC: { funding: 0.0001, oraclePx: 50_000, markPx: 50_000 }, ETH: { funding: 0.0001, oraclePx: 2_000, markPx: 2_000 } },
      }),
      live: { mode: opts.mode, broker, maxOrderUsd: 25, maxSlippage: 0.01 },
    });
    const overview = () => getCopyOverview(store, { orderLimit: 10, journalLimit: 50, now });
    return {
      db, store, svc, exchange, dispatch, fetchState, overview,
      setNow: (t: number) => { now = t; }, setState: (s: State) => { state = s; }, setFailing: (f: boolean) => { failing = f; },
      /** Une valorisation (synchro) puis, si l'intervalle est écoulé, un rééquilibrage, à l'heure `t`. */
      cycle: async (t: number) => { now = t; svc.tick(); await svc.idle(); },
    };
  }

  it('aucun ordre avant la première synchro ; ensuite l’ordre part, plafonné, et tout est noté', async () => {
    const l = liveSetup({ mode: 'reel' });
    begin(l.svc, l.db); // part 100 $ sur 1 000 $ : cible 0,001 BTC (50 $)
    await l.svc.idle();
    expect(l.exchange.order).not.toHaveBeenCalled();
    await l.cycle(T0 + 30_000);
    expect(l.exchange.updateLeverage).toHaveBeenCalledWith({ asset: 0, isCross: true, leverage: 40 });
    // plafond de 25 $ au prix médian : 0,0005 BTC
    expect(l.exchange.order).toHaveBeenCalledWith({
      orders: [{ a: 0, b: true, p: formatPrice(50_000 * 1.01, 5, 'perp'), s: '0.0005', r: false, t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na',
    });
    const o = l.overview();
    expect(o.orders.map((x) => [x.coin, x.sz, x.avgPx, x.midPx])).toEqual([['BTC', 0.0005, 50_010, 50_000]]);
    expect(o.orders[0]!.slippage).toBeCloseTo(0.005);
    expect(o.orders[0]!.fee).toBeCloseTo(0.0005 * 50_010 * cfg.feeRate);
    expect(loadCopyState(l.store)!.positions).toMatchObject([{ coin: 'BTC', szi: 0.0005, entryPx: 50_010 }]);
    expect(o.journal.map((e) => e.message)).toContain(`BTC : ordre réel plafonné à ${formatMoney(25)}`);
    expect(l.dispatch).toHaveBeenCalledTimes(1);
    const alert = l.dispatch.mock.calls[0]![0] as { title: string; body: string; priority: string };
    expect(alert.title).toBe(`🟢 Ordre réel : achat 0,0005 BTC à ${formatMoney(50_010)} (≈ ${formatMoney(0.0005 * 50_010)})`);
    expect(alert.priority).toBe('default');
    expect(alert.body).toContain('http://x/copie?compte=reel');
    expect(loadCopyState(l.db)).toBeNull();
  });

  it('vente réelle : 🔴, vente, reduceOnly quand l’ordre ne fait que réduire, pas de changement de levier', async () => {
    const l = liveSetup({
      mode: 'reel', state: { positions: [{ coin: 'BTC', szi: 0.002, entryPx: 50_000 }], accountValue: 1_000 },
      order: async () => filled('0.001', '49990'),
    });
    begin(l.svc, l.db);
    await l.svc.idle(); // rééquilibrage avant toute synchro : rien ne part
    await l.cycle(T0 + 30_000); // cible 0,001 BTC, position réelle 0,002 : vente de 0,001
    expect(l.exchange.order.mock.calls[0]![0].orders[0]).toMatchObject({ b: false, s: '0.001', r: true });
    expect(l.exchange.updateLeverage).not.toHaveBeenCalled();
    expect(loadCopyState(l.store)!.positions).toMatchObject([{ coin: 'BTC', szi: 0.001 }]);
    expect((l.dispatch.mock.calls[0]![0] as { title: string }).title)
      .toBe(`🔴 Ordre réel : vente 0,001 BTC à ${formatMoney(49_990)} (≈ ${formatMoney(49.99)})`);
  });

  it('synchro : positions locales = positions réelles, équité locale = valeur du compte, ouverture conservée', async () => {
    const l = liveSetup({ mode: 'blanc', state: { positions: [{ coin: 'BTC', szi: 0.001, entryPx: 40_000 }], accountValue: 1_000 } });
    await l.cycle(T0);
    const s = loadCopyState(l.store)!;
    expect(s.positions).toEqual([{ coin: 'BTC', szi: 0.001, entryPx: 40_000, openedAt: T0, funding: 0 }]);
    expect(s.balance).toBeCloseTo(990);
    expect(l.overview().live!.equity).toBeCloseTo(1_000);
    l.setState({ positions: [{ coin: 'BTC', szi: 0.003, entryPx: 45_000 }, { coin: 'ETH', szi: -0.5, entryPx: 2_100 }], accountValue: 1_200 });
    await l.cycle(T0 + 10_000);
    const s2 = loadCopyState(l.store)!;
    expect(s2.positions).toEqual([
      { coin: 'BTC', szi: 0.003, entryPx: 45_000, openedAt: T0, funding: 0 },
      { coin: 'ETH', szi: -0.5, entryPx: 2_100, openedAt: T0 + 10_000, funding: 0 },
    ]);
    expect(l.overview().live!.equity).toBeCloseTo(1_200);
  });

  it('à blanc : ligne au journal (une par crypto et par heure), rien d’envoyé, rien d’inscrit, état inchangé', async () => {
    const l = liveSetup({ mode: 'blanc' });
    begin(l.svc, l.db);
    await l.svc.idle(); // rééquilibrage avant toute synchro : rien ne part
    await l.cycle(T0 + 30_000);
    await l.cycle(T0 + 60_000);
    const lines = l.overview().journal.filter((e) => e.message.startsWith('à blanc'));
    expect(lines.map((e) => e.message)).toEqual([`à blanc : achat 0,0005 BTC (≈ ${formatMoney(25)})`]);
    expect(l.exchange.order).not.toHaveBeenCalled();
    expect(l.exchange.updateLeverage).not.toHaveBeenCalled();
    expect(l.overview().orders).toEqual([]);
    expect(loadCopyState(l.store)!.positions).toEqual([]);
    expect(l.dispatch).not.toHaveBeenCalled();
  });

  it('réseau de test : ordre envoyé avec l’index et le prix du testnet', async () => {
    const l = liveSetup({
      mode: 'reel', order: async () => filled('0.0005', '60100'),
      venue: { markets: async () => ({ BTC: { szDecimals: 5, maxLeverage: 20, asset: 3 } }), mids: async () => ({ BTC: 60_000 }) },
    });
    begin(l.svc, l.db);
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    expect(l.exchange.updateLeverage).toHaveBeenCalledWith({ asset: 3, isCross: true, leverage: 20 });
    expect(l.exchange.order.mock.calls[0]![0].orders[0]).toMatchObject({ a: 3, b: true, p: formatPrice(60_000 * 1.01, 5, 'perp'), s: '0.0005' });
  });

  it('crypto absente du réseau de test : ignorée, une ligne au journal par heure, ni alerte ni envoi', async () => {
    const l = liveSetup({ mode: 'reel', venue: { markets: async () => ({}), mids: async () => ({}) } });
    begin(l.svc, l.db);
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    await l.cycle(T0 + 60_000);
    expect(l.exchange.order).not.toHaveBeenCalled();
    expect(l.exchange.updateLeverage).not.toHaveBeenCalled();
    expect(l.dispatch).not.toHaveBeenCalled();
    const lines = l.overview().journal.map((e) => e.message).filter((m) => m.includes('absent du réseau de test'));
    expect(lines).toEqual(['BTC : BTC absent du réseau de test, ordre ignoré']);
    expect(l.overview().journal.some((e) => e.kind === 'erreur')).toBe(false);
  });

  it('ordre refusé : journal « erreur » et une seule alerte ⚠️ par crypto et par heure', async () => {
    const l = liveSetup({
      mode: 'reel',
      order: async () => ({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin' }] } } }),
    });
    begin(l.svc, l.db);
    await l.svc.idle(); // rééquilibrage avant toute synchro : rien ne part
    await l.cycle(T0 + 30_000);
    await l.cycle(T0 + 60_000);
    expect(l.exchange.order).toHaveBeenCalledTimes(2); // une tentative par cycle, pas de nouvelle tentative dans le cycle
    const errors = l.overview().journal.filter((e) => e.kind === 'erreur').map((e) => e.message);
    expect(errors).toEqual(['BTC : ordre réel refusé (Insufficient margin)']); // une ligne par crypto et par heure
    expect(l.dispatch).toHaveBeenCalledTimes(1);
    expect(l.dispatch.mock.calls[0]![0]).toMatchObject({ title: '⚠️ Ordre réel refusé', priority: 'high' });
    expect(l.overview().orders).toEqual([]);
    expect(loadCopyState(l.store)!.positions).toEqual([]);
    // une heure plus tard (veille de 59 min : l'attente de relevés frais est relancée, puis les relevés arrivent)
    await l.cycle(T0 + 30_000 + HOUR);
    l.svc.onAccountValue('0xa', 1_000_000);
    l.svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await l.cycle(T0 + 30_000 + HOUR + 1_000);
    expect(l.dispatch).toHaveBeenCalledTimes(2);
  });

  /** 0xa détient BTC et ETH : deux ordres d'ouverture, BTC en premier. */
  const beginTwo = async (l: ReturnType<typeof liveSetup>) => {
    begin(l.svc, l.db);
    l.svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }, { coin: 'ETH', szi: 100 }]);
    await l.svc.idle(); // rééquilibrage avant toute synchro : rien ne part
  };
  const sent = (l: ReturnType<typeof liveSetup>) => l.exchange.order.mock.calls.map((c) => c[0].orders[0]!.a);

  it('refus clair d’Hyperliquid (réponse ou exception du SDK) : les ordres des autres cryptos partent quand même', async () => {
    const replies: ExchangeLike['order'][] = [
      async () => ({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin' }] } } }),
      async () => { throw new ApiRequestError({ status: 'err', response: 'Insufficient margin' } as never, 'Insufficient margin'); },
    ];
    for (const refuse of replies) {
      const l = liveSetup({ mode: 'reel', order: async (p) => (p.orders[0]!.a === 0 ? refuse(p) : filled('0.0125', '2000')) });
      await beginTwo(l);
      await l.cycle(T0 + 30_000);
      expect(sent(l)).toEqual([0, 1]);
      expect(loadCopyState(l.store)!.positions).toMatchObject([{ coin: 'ETH', szi: 0.0125 }]);
    }
  });

  it('issue inconnue (délai dépassé) : plus aucun ordre avant la synchro, puis cette crypto passe en dernier', async () => {
    const l = liveSetup({ mode: 'reel', order: async (p) => {
      if (p.orders[0]!.a === 0) throw new Error('timeout');
      return filled('0.0125', '2000');
    } });
    await beginTwo(l);
    await l.cycle(T0 + 30_000);
    expect(sent(l)).toEqual([0]); // l'ordre est peut-être passé : on ne continue pas à l'aveugle
    await l.cycle(T0 + 60_000);
    expect(sent(l)).toEqual([0, 1, 0]);
  });

  it('même refus sur plusieurs cryptos (clé invalide) : une seule alerte par heure, une ligne au journal par crypto', async () => {
    const l = liveSetup({ mode: 'reel', order: async () => ({ status: 'err', response: 'User or API Wallet 0xabc123 does not exist.' }) });
    await beginTwo(l);
    await l.cycle(T0 + 30_000);
    await l.cycle(T0 + 60_000);
    expect(sent(l)).toEqual([0, 1, 0, 1]);
    expect(l.dispatch).toHaveBeenCalledTimes(1);
    const alert = l.dispatch.mock.calls[0]![0] as { title: string; body: string };
    expect(alert).toMatchObject({ title: '⚠️ 2 ordres réels refusés', priority: 'high', critical: true });
    expect(alert.body).toContain('BTC, ETH : User or API Wallet 0xabc123 does not exist.');
    expect(l.overview().journal.filter((e) => e.kind === 'erreur')).toHaveLength(2);
  });

  it('motifs différents : une alerte chacun ; les nombres du message ne font pas un autre motif', async () => {
    const refuse = (msg: (a: number) => string) => liveSetup({ mode: 'reel', order: async (p) => ({ status: 'err', response: msg(p.orders[0]!.a) }) });
    const same = refuse((a) => `Order must have minimum value of $10. asset=${a}`);
    await beginTwo(same);
    await same.cycle(T0 + 30_000);
    expect(same.dispatch).toHaveBeenCalledTimes(1);
    const other = refuse((a) => (a === 0 ? 'Insufficient margin' : 'Reduce only order would increase position'));
    await beginTwo(other);
    await other.cycle(T0 + 30_000);
    expect(other.dispatch.mock.calls.map((c) => (c[0] as { title: string }).title)).toEqual(['⚠️ Ordre réel refusé', '⚠️ Ordre réel refusé']);
  });

  it('issue inconnue : l’alerte et le journal disent « non confirmé », pas « refusé »', async () => {
    const l = liveSetup({ mode: 'reel', order: async () => { throw new Error('timeout'); } });
    await beginTwo(l);
    await l.cycle(T0 + 30_000);
    const alert = l.dispatch.mock.calls[0]![0] as { title: string; body: string };
    expect(alert.title).toBe('⚠️ Ordre réel non confirmé');
    expect(alert.body).toContain('BTC : timeout ; il est peut-être passé');
    expect(l.overview().journal.map((e) => e.message)).toContain('BTC : ordre réel non confirmé (timeout), peut-être passé');
  });

  it('compte réel illisible depuis 5 min : une seule alerte, puis une au retour', async () => {
    const l = liveSetup({ mode: 'reel' });
    await l.cycle(T0);
    l.setFailing(true);
    await l.cycle(T0 + 10_000);
    await l.cycle(T0 + 300_000);
    expect(l.dispatch).not.toHaveBeenCalled(); // 4 min 50 de panne
    for (let i = 31; i <= 400; i++) await l.cycle(T0 + i * 10_000);
    expect(l.dispatch).toHaveBeenCalledTimes(1);
    expect(l.dispatch.mock.calls[0]![0]).toMatchObject({ title: '⚠️ Compte réel illisible depuis 5 min', priority: 'high', critical: true });
    l.setFailing(false);
    await l.cycle(T0 + 4_010_000);
    await l.cycle(T0 + 4_020_000);
    expect(l.dispatch).toHaveBeenCalledTimes(2);
    expect(l.dispatch.mock.calls[1]![0]).toMatchObject({ title: '✅ Compte réel de nouveau lisible' });
  });

  it('message d’erreur de 500 caractères : tronqué à 200 dans le journal et l’alerte', async () => {
    const long = 'y'.repeat(500);
    const l = liveSetup({ mode: 'reel', order: async () => { throw new Error(long); } });
    begin(l.svc, l.db);
    await l.svc.idle(); // rééquilibrage avant toute synchro : rien ne part
    await l.cycle(T0 + 30_000);
    const msg = l.overview().journal.find((e) => e.kind === 'erreur')!.message;
    expect(msg).toBe(`BTC : ordre réel non confirmé (${'y'.repeat(200)}), peut-être passé`);
    const body = (l.dispatch.mock.calls[0]![0] as { body: string }).body;
    expect(body).toContain('y'.repeat(200));
    expect(body).not.toContain('y'.repeat(201));
  });

  it('synchro en échec depuis plus de 60 s : aucun ordre, erreur au journal une fois par heure', async () => {
    const l = liveSetup({ mode: 'reel' });
    await l.cycle(T0); // synchro réussie
    l.setFailing(true);
    await l.cycle(T0 + 10_000); // échec, mais synchro réussie il y a 10 s : rien à planifier pour l'instant
    l.setNow(T0 + 61_000);
    begin(l.svc, l.db); // relevés des traders : rééquilibrage avec une synchro vieille de 61 s
    await l.svc.idle();
    await l.cycle(T0 + 91_000);
    await l.cycle(T0 + 121_000);
    expect(l.exchange.order).not.toHaveBeenCalled();
    const errors = l.overview().journal.filter((e) => e.kind === 'erreur');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/synchronisation/i);
    l.setFailing(false);
    await l.cycle(T0 + 151_000);
    expect(l.exchange.order).toHaveBeenCalledTimes(1);
  });

  it('jour de départ pris sur la valeur réelle, pas sur le capital de départ : pas de stop journalier à tort', async () => {
    const l = liveSetup({ mode: 'reel', state: { positions: [], accountValue: 500 } }); // capital de départ 100 $, compte réel 500 $
    begin(l.svc, l.db);
    await l.svc.idle();
    l.setFailing(true);
    await l.cycle(T0 + 10_000); // synchro en échec : ni équité ni jour notés sur l'état local périmé
    expect(l.overview().live).toBeNull();
    l.setFailing(false);
    l.setState({ positions: [], accountValue: 50 }); // 50 $ réels : sous 95 % des 100 $ de départ
    await l.cycle(T0 + 30_000);
    expect(loadCopyState(l.store)!.today).toEqual({ day: '2026-12-14', startEquity: 50 });
    expect(l.overview().journal.map((e) => e.kind)).not.toContain('stop');
    expect(l.overview().live!.stopped).toBe(false);
  });

  it('envoi en échec ambigu : plus aucun ordre avant la synchro suivante réussie', async () => {
    const l = liveSetup({ mode: 'reel', order: async () => { throw new Error('délai dépassé'); } });
    begin(l.svc, l.db);
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    expect(l.exchange.order).toHaveBeenCalledTimes(1);
    l.svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]); // nouveau relevé : rééquilibrage avant toute valorisation
    await l.svc.idle();
    expect(l.exchange.order).toHaveBeenCalledTimes(1);
    await l.cycle(T0 + 60_000); // synchro réussie, puis rééquilibrage
    expect(l.exchange.order).toHaveBeenCalledTimes(2);
  });

  it('levier en échec : même invalidation, pas d’ordre avant la synchro suivante', async () => {
    const l = liveSetup({ mode: 'reel' });
    l.exchange.updateLeverage.mockRejectedValueOnce(new Error('réseau'));
    begin(l.svc, l.db);
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    l.svc.onPositions('0xa', [{ coin: 'BTC', szi: 10 }]);
    await l.svc.idle();
    expect(l.exchange.order).not.toHaveBeenCalled();
    expect(l.dispatch.mock.calls.map((c) => (c[0] as { title: string }).title)).toEqual(['⚠️ Ordre réel non envoyé']);
    await l.cycle(T0 + 60_000);
    expect(l.exchange.order).toHaveBeenCalledTimes(1);
  });

  it('première synchro : positions hors copie et valeur du compte notées une seule fois', async () => {
    const l = liveSetup({ mode: 'blanc', state: { positions: [{ coin: 'ETH', szi: -0.5, entryPx: 2_100 }], accountValue: 1_000 } });
    begin(l.svc, l.db);
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    await l.cycle(T0 + 60_000);
    const lines = l.overview().journal.filter((e) => e.message.includes('hors copie'));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain(formatMoney(1_000));
    expect(lines[0]!.message).toContain('positions hors copie au démarrage : ETH');
    expect(lines[0]!.message).toContain('elles seront soldées');
  });

  it('bascule long → short : r = false, seule la partie qui ouvre est plafonnée, levier réglé', async () => {
    const l = liveSetup({
      mode: 'reel', state: { positions: [{ coin: 'BTC', szi: 0.0004, entryPx: 50_000 }], accountValue: 1_000 },
      order: async () => filled('0.0009', '49990'),
    });
    begin(l.svc, l.db);
    l.svc.onPositions('0xa', [{ coin: 'BTC', szi: -10 }]); // cible −0,001 BTC
    await l.svc.idle();
    await l.cycle(T0 + 30_000);
    // ferme 0,0004 en entier, ouvre 0,001 plafonné à 25 $ (0,0005) : vente de 0,0009
    expect(l.exchange.order.mock.calls[0]![0].orders[0]).toMatchObject({ a: 0, b: false, s: '0.0009', r: false });
    expect(l.exchange.updateLeverage).toHaveBeenCalledWith({ asset: 0, isCross: true, leverage: 40 });
    expect(loadCopyState(l.store)!.positions).toMatchObject([{ coin: 'BTC', szi: -0.0005 }]);
  });

  it('stop journalier actif : les réductions partent, les ouvertures non', async () => {
    const l = liveSetup({
      mode: 'reel', state: { positions: [{ coin: 'ETH', szi: -0.5, entryPx: 2_000 }], accountValue: 1_000 },
      order: async () => filled('0.5', '2001'),
    });
    await l.cycle(T0); // jour de départ à 1 000 $
    l.setState({ positions: [{ coin: 'ETH', szi: -0.5, entryPx: 2_000 }], accountValue: 900 });
    await l.cycle(T0 + 10_000); // −10 % : stop
    expect(l.overview().journal.map((e) => e.kind)).toContain('stop');
    begin(l.svc, l.db); // cible : BTC long (ouverture bloquée), ETH à 0 (rachat qui réduit)
    await l.svc.idle();
    expect(l.exchange.order).toHaveBeenCalledTimes(1);
    expect(l.exchange.order.mock.calls[0]![0].orders[0]).toMatchObject({ a: 1, b: true, s: '0.5', r: true });
    expect(l.exchange.updateLeverage).not.toHaveBeenCalled();
  });

  it('synchro en échec après un succès : ni point d’équité ni changement de jour sur l’état périmé', async () => {
    const l = liveSetup({ mode: 'blanc' });
    await l.cycle(T0);
    expect(getCopyEquity(l.store, 0, 100)).toHaveLength(1);
    l.setFailing(true);
    await l.cycle(T0 + 61_000);
    await l.cycle(T0 + 122_000);
    await l.cycle(Date.UTC(2026, 11, 14, 23, 30)); // lendemain à Paris
    expect(getCopyEquity(l.store, 0, 100)).toHaveLength(1);
    expect(loadCopyState(l.store)!.today!.day).toBe('2026-12-14');
  });

  it('pas de funding ni de liquidation simulés', async () => {
    const l = liveSetup({ mode: 'blanc', state: { positions: [{ coin: 'BTC', szi: 0.001, entryPx: 50_000 }], accountValue: 1_000 } });
    await l.cycle(T0);
    l.setState({ positions: [{ coin: 'BTC', szi: 0.001, entryPx: 50_000 }], accountValue: 0.5 }); // sous la marge de maintien simulée
    await l.cycle(T0 + HOUR);
    await l.cycle(T0 + 2 * HOUR);
    const o = l.overview();
    expect(o.costs.funding).toBe(0);
    expect(o.journal.map((e) => e.kind)).not.toContain('liquidation');
    expect(l.dispatch.mock.calls.map((c) => (c[0] as { title: string }).title).filter((t) => t.includes('liquid'))).toEqual([]);
    expect(loadCopyState(l.store)!.positions).toMatchObject([{ coin: 'BTC', szi: 0.001 }]);
    expect(l.overview().live!.equity).toBeCloseTo(0.5);
  });
});
