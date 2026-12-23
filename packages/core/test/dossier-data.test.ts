import { describe, expect, it } from 'vitest';
import type { CopyOrder } from '../src/copy/types';
import {
  collectDossier, collectValidation, insertCopyEquity, insertCopyFunding, insertCopyJournal, insertCopyOrder, openDb, setCopyMeta, type Db, type DossierSource,
} from '../src/db';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14);
const NOW = T0 + 3 * DAY;

/** Un relevé toutes les 5 min, l'équité allant tout droit de `from` à `to`. */
function account(from: number, to: number, start = T0): Db {
  const db = openDb(':memory:');
  for (let t = start; t <= NOW; t += 5 * MIN) {
    insertCopyEquity(db, { time: t, equity: from + ((to - from) * (t - start)) / (NOW - start), balance: 0, margin: 0, exposure: 0 });
  }
  return db;
}
const source = (id: string, db: Db, capital: number): DossierSource => ({ id, label: id === 'main' ? '10 000 $' : id, startingCapital: capital, feeRate: 0.00045, open: () => db });
const order: CopyOrder = {
  time: T0 + DAY, coin: 'BTC', sz: -2, avgPx: 50, midPx: 50, slippage: 0.2, fee: 1, realizedPnl: 0, reason: 'rééquilibrage', contributors: [], lagMs: null,
};
const fail = (id: string, e: Error) => { throw new Error(`${id} : ${e.message}`); };

describe('collectDossier (lecture commune au rapport et à la page Décision)', () => {
  it('lit chaque compte et compare les démos au témoin', () => {
    const demo = account(100, 90, T0 + DAY);
    insertCopyOrder(demo, order);
    insertCopyFunding(demo, [{ time: T0 + DAY, coin: 'BTC', rate: 0, amount: -0.5 }]);
    insertCopyJournal(demo, { time: T0 + DAY, kind: 'stop', message: '' });
    insertCopyJournal(demo, { time: T0 + DAY, kind: 'ordre', message: '' });
    setCopyMeta(demo, 'live', JSON.stringify({ equity: 90, exposure: 180 }));
    const d = collectDossier([source('main', account(10_000, 13_000), 10_000), source('100', demo, 100)], NOW, fail);

    expect(d.accounts.map((a) => a.id)).toEqual(['main', '100']);
    expect(d.accounts[1]).toMatchObject({ stops: 1, exposure: 2, performance: { orders: 1, volume: 100, fees: 1, slippage: 0.2, funding: -0.5 }, gaps: { short: 0, long: 0 }, daily: { days: 1, losses: 1 } });
    expect(d.accounts[1]!.performance.returnPct).toBeCloseTo(-10, 6);
    expect(d.accounts[0]!.exposure).toBeNull();
    expect(d.comparisons?.controlLabel).toBe('10 000 $');
    const r = d.comparisons?.demos[0]?.result;
    expect(r?.from).toBe(T0 + DAY);
    expect(r?.demo.returnPct).toBeCloseTo(-10, 6);
    expect(r?.control.returnPct).toBeCloseTo((13_000 / 11_000 - 1) * 100, 6);
    expect(d).toMatchObject({ agentsAccount: '10 000 $', placeboConclusive: false });
  });

  it('chiffre ce que l\'équité a gagné ou perdu pendant les trous terminés', () => {
    const db = openDb(':memory:');
    // Trous de 30 min (−11) puis de 2 h (+5) ; le trou en cours jusqu'à NOW n'a pas de relevé après.
    for (const [min, equity] of [[0, 100], [5, 101], [35, 90], [40, 92], [160, 97]] as const) {
      insertCopyEquity(db, { time: T0 + min * MIN, equity, balance: 0, margin: 0, exposure: 0 });
    }
    const d = collectDossier([source('main', db, 100)], NOW, fail);
    expect(d.accounts[0]!.gaps).toMatchObject({ short: 1, long: 2, moveUsd: -6, worstMoveUsd: -11 });
  });

  it('compte illisible : signalé et écarté ; sans témoin, aucune comparaison', () => {
    const errors: string[] = [];
    const broken: DossierSource = { ...source('main', openDb(':memory:'), 10_000), open: () => { throw new Error('verrou'); } };
    const d = collectDossier([broken, source('100', account(100, 90), 100)], NOW, (id, e) => errors.push(`${id} ${e.message}`));
    expect(errors).toEqual(['main verrou']);
    expect(d.accounts.map((a) => a.id)).toEqual(['100']);
    expect(d.placebo.map((p) => p.id)).toEqual(['100']);
    expect(d.comparisons).toBeUndefined();
    expect(d.agentsAccount).toBeUndefined();
  });

  it('base neuve : tout à zéro, sans planter', () => {
    const d = collectDossier([source('main', openDb(':memory:'), 10_000)], NOW, fail);
    expect(d.accounts[0]).toMatchObject({ performance: { finalEquity: 10_000, days: 0 }, daily: { days: 0 }, exposure: null });
  });
});

describe('collectValidation', () => {
  it('sans trader mesuré : un rapport par horizon, rien de concluant', () => {
    const v = collectValidation(openDb(':memory:'), [7, 14], { topN: 10, trials: 1 });
    expect(v.reports.map((r) => r.horizonDays)).toEqual([7, 14]);
    expect(v.conclusive).toBe(false);
  });
});
