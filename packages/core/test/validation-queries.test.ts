import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  insertCandidates, insertOutcome, listDueCandidates, listValidationRows, openDb, openDbReadonlyDrizzle, validationMeta,
  type CandidateRecord,
} from '../src/db';
import { CAPITAL_FALLBACK_NOTE } from '../src/scoring/outcome';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const cand = (o: Partial<CandidateRecord> = {}): CandidateRecord => ({
  runTime: 1000, address: '0xa', rawRank: 1, status: 'retenu', reasons: [], score: 0.8, scoreRank: 1, tracked: true,
  base: { time: 1000, pnl: 100, value: 10_000 }, metricsJson: '{}', ...o,
});

describe('photo des candidats : discovery_candidates', () => {
  it('enregistre retenus et rejetés, et compte découvertes et traders distincts', () => {
    const db = openDb(':memory:');
    expect(validationMeta(db)).toEqual({ runs: 0, firstRun: null, lastRun: null, traders: 0 });
    insertCandidates(db, [
      cand(),
      cand({ address: '0xb', rawRank: 2, status: 'rejeté', reasons: ['minTradeCount'], score: null, scoreRank: null, tracked: false }),
      cand({ runTime: 5000, base: null }),
    ]);
    expect(validationMeta(db)).toEqual({ runs: 2, firstRun: 1000, lastRun: 5000, traders: 2 });
  });

  it('ignore sans erreur un candidat déjà enregistré pour la même découverte', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand()]);
    expect(() => insertCandidates(db, [cand({ score: 0.1 }), cand({ address: '0xb' })])).not.toThrow();
    expect(validationMeta(db).traders).toBe(2);
  });

  it('une liste vide ne fait rien', () => {
    const db = openDb(':memory:');
    expect(() => insertCandidates(db, [])).not.toThrow();
  });
});

describe('candidats à mesurer : listDueCandidates', () => {
  const margin = 2 * HOUR;

  it('n\'est dû qu\'une fois horizon + marge écoulés', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand()]);
    const target = 1000 + 7 * DAY + margin;
    expect(listDueCandidates(db, target - 1, [7], margin)).toEqual([]);
    expect(listDueCandidates(db, target, [7], margin)).toEqual([
      { id: 1, address: '0xa', horizonDays: 7, base: { time: 1000, pnl: 100, value: 10_000 } },
    ]);
  });

  it('donne une ligne par horizon dû, et plus l\'horizon déjà mesuré, même non mesurable', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand()]);
    const now = 1000 + 14 * DAY + margin;
    expect(listDueCandidates(db, now, [7, 14], margin).map((d) => d.horizonDays)).toEqual([7, 14]);
    insertOutcome(db, { candidateId: 1, horizonDays: 7, measuredAt: now, roi: null, pnl: null, status: 'non mesurable', note: 'points trop espacés' });
    expect(listDueCandidates(db, now, [7, 14], margin).map((d) => d.horizonDays)).toEqual([14]);
  });

  it('ignore les candidats sans base de mesure', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand({ base: null })]);
    expect(listDueCandidates(db, 1000 + 30 * DAY, [7, 14], margin)).toEqual([]);
  });
});

describe('lignes du rapport : listValidationRows', () => {
  it('rend le ROI de l\'horizon demandé, ou null sans mesure ou si non mesurable', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [
      cand(),
      cand({ address: '0xb', rawRank: 2, status: 'rejeté', reasons: ['minTradeCount'], score: null, scoreRank: null, tracked: false }),
      cand({ address: '0xc', rawRank: 3, score: 0.5, scoreRank: 2 }),
    ]);
    insertOutcome(db, { candidateId: 1, horizonDays: 7, measuredAt: 9, roi: 0.1, pnl: 1000, status: 'ok', note: null });
    insertOutcome(db, { candidateId: 1, horizonDays: 14, measuredAt: 9, roi: 0.3, pnl: 3000, status: 'ok', note: null });
    insertOutcome(db, { candidateId: 3, horizonDays: 7, measuredAt: 9, roi: null, pnl: null, status: 'non mesurable', note: 'valeur' });
    expect(listValidationRows(db, 7)).toEqual([
      { runTime: 1000, address: '0xa', status: 'retenu', rawRank: 1, scoreRank: 1, score: 0.8, roi: 0.1, atSnapshotValue: false },
      { runTime: 1000, address: '0xb', status: 'rejeté', rawRank: 2, scoreRank: null, score: null, roi: null, atSnapshotValue: false },
      { runTime: 1000, address: '0xc', status: 'retenu', rawRank: 3, scoreRank: 2, score: 0.5, roi: null, atSnapshotValue: false },
    ]);
    expect(listValidationRows(db, 14).map((r) => r.roi)).toEqual([0.3, null, null]);
  });

  it('signale un ROI rapporté à la valeur à la photo (note de repli de la mesure)', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand(), cand({ address: '0xb', rawRank: 2 })]);
    insertOutcome(db, { candidateId: 1, horizonDays: 7, measuredAt: 9, roi: 0.1, pnl: 1000, status: 'ok', note: CAPITAL_FALLBACK_NOTE });
    insertOutcome(db, { candidateId: 2, horizonDays: 7, measuredAt: 9, roi: 0.2, pnl: 2000, status: 'ok', note: null });
    expect(listValidationRows(db, 7).map((r) => r.atSnapshotValue)).toEqual([true, false]);
  });

  it('une base vide donne une liste vide', () => {
    expect(listValidationRows(openDb(':memory:'), 7)).toEqual([]);
  });

  it('un doublon de mesure est ignoré sans écraser la première', () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand()]);
    insertOutcome(db, { candidateId: 1, horizonDays: 7, measuredAt: 9, roi: 0.1, pnl: 1000, status: 'ok', note: null });
    expect(() => insertOutcome(db, { candidateId: 1, horizonDays: 7, measuredAt: 10, roi: 0.9, pnl: 9000, status: 'ok', note: null })).not.toThrow();
    expect(listValidationRows(db, 7)[0]!.roi).toBe(0.1);
  });
});

describe('lecture seule d\'une base sur disque : openDbReadonlyDrizzle', () => {
  it('relit les lignes du rapport sans pouvoir écrire', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stalk-ro-'));
    try {
      const file = join(dir, 'ro.db');
      insertCandidates(openDb(file), [cand()]);
      const ro = openDbReadonlyDrizzle(file);
      expect(listValidationRows(ro, 7).map((r) => r.address)).toEqual(['0xa']);
      expect(validationMeta(ro).runs).toBe(1);
      expect(() => insertCandidates(ro, [cand({ address: '0xz' })])).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
