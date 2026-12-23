import { describe, expect, it } from 'vitest';
import type { AdviceRecord } from '../src/copy';
import {
  countAdviceSince, insertAdvice, insertCopyJournal, latestCopyJournal, listAdvice, listAdviceBetween, listAdviceDue,
  dueAdviceQuery, openDb, setAdvicePrice,
} from '../src/db';

const HOUR = 3_600_000;
const rec = (time: number, o: Partial<AdviceRecord> = {}): AdviceRecord => ({
  time, coin: 'BTC', sz: 0.02, valueUsd: 1000, refPx: 50_000, decision: 'copier', factor: 1, reason: 'ok',
  failure: null, durationMs: 5000, mode: 'observation', px1h: null, px24h: null, ...o,
});

describe('table copy_supervisor', () => {
  it('enregistre, compte et relit les avis', () => {
    const db = openDb(':memory:');
    const a = insertAdvice(db, rec(1000));
    const b = insertAdvice(db, rec(2000, { decision: null, factor: null, reason: null, failure: 'délai de 30 s dépassé' }));
    expect(b).toBeGreaterThan(a);
    expect(countAdviceSince(db, 1500)).toBe(1);
    expect(countAdviceSince(db, 0)).toBe(2);
    expect(listAdvice(db, 10).map((r) => r.id)).toEqual([b, a]);
    expect(listAdvice(db, 10)[0]).toMatchObject({ decision: null, failure: 'délai de 30 s dépassé', mode: 'observation' });
    expect(listAdviceBetween(db, 0, 1500).map((r) => r.id)).toEqual([a]);
  });

  it('liste les derniers avis, filtrés par mode si demandé', () => {
    const db = openDb(':memory:');
    const a = insertAdvice(db, rec(1000, { mode: 'observation' }));
    const b = insertAdvice(db, rec(2000, { mode: 'actif' }));
    expect(listAdvice(db, 10, 'observation').map((r) => r.id)).toEqual([a]);
    expect(listAdvice(db, 10, 'actif').map((r) => r.id)).toEqual([b]);
    expect(listAdvice(db, 10).map((r) => r.id)).toEqual([b, a]);
  });

  it('liste les avis dont le prix à 1 h ou à 24 h est dû, sans les échecs', () => {
    const db = openDb(':memory:');
    const now = 100 * HOUR;
    const old = insertAdvice(db, rec(now - 25 * HOUR));
    const recent = insertAdvice(db, rec(now - 2 * HOUR));
    insertAdvice(db, rec(now - 10 * 60_000));
    insertAdvice(db, rec(now - 2 * HOUR, { decision: null, failure: 'x' }));
    expect(listAdviceDue(db, now).map((r) => r.id)).toEqual([old, recent]);
    setAdvicePrice(db, old, '1h', 49_000);
    setAdvicePrice(db, old, '24h', 48_000);
    setAdvicePrice(db, recent, '1h', 51_000);
    expect(listAdviceDue(db, now)).toEqual([]);
    expect(listAdvice(db, 10).find((r) => r.id === old)).toMatchObject({ px1h: 49_000, px24h: 48_000 });
  });

  it('un index partiel sert la requête des prix dus', () => {
    const db = openDb(':memory:');
    const { sql: text, params } = dueAdviceQuery(db, 100 * HOUR).toSQL();
    const client = (db as unknown as { $client: { prepare(q: string): { all(...p: unknown[]): unknown[] } } }).$client;
    const plan = client.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params) as { detail: string }[];
    const detail = plan.map((r) => r.detail).join(' | ');
    expect(detail).toContain('USING INDEX copy_supervisor_due');
  });

  it('relit les dernières lignes du journal, la plus récente d’abord', () => {
    const db = openDb(':memory:');
    insertCopyJournal(db, { time: 1, kind: 'top10', message: 'a' });
    insertCopyJournal(db, { time: 2, kind: 'garde-fou', message: 'b' });
    insertCopyJournal(db, { time: 3, kind: 'agent', message: 'c' });
    expect(latestCopyJournal(db, 2).map((e) => e.message)).toEqual(['c', 'b']);
  });
});
