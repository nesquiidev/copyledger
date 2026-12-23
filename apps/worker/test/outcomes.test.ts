import { describe, expect, it } from 'vitest';
import { insertCandidates, listDueCandidates, listValidationRows, openDb, type CandidateRecord } from '@copyledger/core/db';
import type { PerpHistory } from '@copyledger/core/types';
import { measureOutcomes, OUTCOME_HORIZONS, OUTCOME_MARGIN_MS } from '../src/outcomes';

const DAY = 86_400_000;
const T0 = 100 * DAY; // heure de la photo

const cand = (address: string, o: Partial<CandidateRecord> = {}): CandidateRecord => ({
  runTime: T0, address, rawRank: 1, status: 'retenu', reasons: [], score: 0.5, scoreRank: 1, tracked: true,
  base: { time: T0, pnl: 100, value: 1000 }, metricsJson: '{}', ...o,
});

const pnl = (...pts: [number, number][]): PerpHistory => ({ accountValue: [], pnl: pts.map(([d, v]) => ({ time: T0 + d * DAY, value: v })) });

/** Gain cumulé de la fenêtre : 100 à la photo, 150 à 6,75 j, 250 à 7,25 j (donc 200 à 7 j), 300 à 13,9 j, 500 à 14,1 j (donc 400 à 14 j). */
const FULL = pnl([0, 100], [6.75, 150], [7.25, 250], [13.9, 300], [14.1, 500]);

function fakeClient(histories: Record<string, PerpHistory | Error>) {
  const calls: string[] = [];
  return {
    calls,
    portfolio: async (user: string, _priority?: string, window?: string) => {
      calls.push(`${user}:${window}`);
      const h = histories[user];
      if (h instanceof Error) throw h;
      return h ?? pnl();
    },
  };
}

const margin = OUTCOME_MARGIN_MS;

describe('mesure du ROI des candidats : measureOutcomes', () => {
  it('mesure les deux horizons d\'une adresse avec un seul appel portfolio (perpMonth)', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const client = fakeClient({ '0xa': FULL });
    const r = await measureOutcomes({ client, db, now: () => T0 + 14 * DAY + margin, log: () => {} });
    expect(r).toEqual({ measured: 2, failed: 0 });
    expect(client.calls).toEqual(['0xa:perpMonth']);
    // 7 j : (200 − 100) / 1000 = 0,1 ; 14 j : (400 − 100) / 1000 = 0,3
    expect(listValidationRows(db, 7)[0]!.roi).toBeCloseTo(0.1);
    expect(listValidationRows(db, 14)[0]!.roi).toBeCloseTo(0.3);
    expect(listDueCandidates(db, T0 + 30 * DAY, OUTCOME_HORIZONS, margin)).toEqual([]);
  });

  it('rapporte le gain à la valeur moyenne du compte sur la fenêtre, pas à sa valeur à la photo', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]); // valeur à la photo : 1000
    // Le trader a retiré la moitié de son compte : 500 pendant toute la mesure (un point par jour, de 0 à 15 j).
    const accountValue = Array.from({ length: 16 }, (_, d) => ({ time: T0 + d * DAY, value: 500 }));
    const client = fakeClient({ '0xa': { ...FULL, accountValue } });
    await measureOutcomes({ client, db, now: () => T0 + 14 * DAY + margin, log: () => {} });
    // 7 j : gain 100 / 500 = 0,2 (et non 0,1) ; 14 j : gain 300 / 500 = 0,6 (et non 0,3)
    expect(listValidationRows(db, 7)[0]!.roi).toBeCloseTo(0.2);
    expect(listValidationRows(db, 14)[0]!.roi).toBeCloseTo(0.6);
  });

  it('sert d\'un seul appel les photos de plusieurs jours du même trader', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa'), cand('0xa', { runTime: T0 + DAY, base: { time: T0 + DAY, pnl: 150, value: 1000 } })]);
    // 1re photo (base T0, gain 100) : échéance T0 + 7 j, gain interpolé 180 ; 2de (base T0 + 1 j, gain 150) : échéance T0 + 8 j, gain 350
    // (même série pour les deux : seule la différence entre deux points de la série a un sens)
    const client = fakeClient({ '0xa': pnl([0, 100], [1, 150], [6.9, 170], [7.1, 190], [7.9, 300], [8.1, 400]) });
    const r = await measureOutcomes({ client, db, now: () => T0 + 8 * DAY + margin, log: () => {} });
    expect(client.calls).toHaveLength(1);
    expect(r.measured).toBe(2);
    const rois = listValidationRows(db, 7).map((x) => x.roi);
    expect(rois[0]).toBeCloseTo(0.08); // (180 − 100) / 1000
    expect(rois[1]).toBeCloseTo(0.2); // (350 − 150) / 1000
  });

  it('ne fait aucun appel ni aucun journal quand rien n\'est dû', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const client = fakeClient({ '0xa': FULL });
    const logs: string[] = [];
    const r = await measureOutcomes({ client, db, now: () => T0 + DAY, log: (m) => logs.push(m) });
    expect(r).toEqual({ measured: 0, failed: 0 });
    expect(client.calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('laisse due une adresse en erreur d\'API, et mesure les autres (jusqu\'à la moitié en erreur)', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa'), cand('0xb', { rawRank: 2 })]);
    const client = fakeClient({ '0xa': new Error('HTTP 500'), '0xb': FULL });
    const now = T0 + 7 * DAY + margin;
    const r = await measureOutcomes({ client, db, now: () => now, log: () => {} });
    expect(r).toEqual({ measured: 1, failed: 1 });
    expect(listDueCandidates(db, now, [7], margin).map((d) => d.address)).toEqual(['0xa']);
  });

  it('interrompt le passage quand plus de la moitié des adresses sont en erreur', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa'), cand('0xb', { rawRank: 2 }), cand('0xc', { rawRank: 3 })]);
    const client = fakeClient({ '0xa': new Error('HTTP 500'), '0xb': new Error('HTTP 500'), '0xc': FULL });
    const logs: string[] = [];
    const r = await measureOutcomes({ client, db, now: () => T0 + 7 * DAY + margin, log: (m) => logs.push(m) });
    expect(client.calls).toHaveLength(2); // 0xc n'est pas interrogée
    expect(r).toEqual({ measured: 0, failed: 2 });
    expect(logs.some((l) => l.includes('mesure interrompue : 2/3'))).toBe(true);
  });

  it('enregistre « non mesurable » (points trop espacés) et ne le retente plus', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const client = fakeClient({ '0xa': pnl([0, 100], [6, 150], [8, 250]) }); // écart de 48 h autour de l'échéance
    const now = T0 + 7 * DAY + margin;
    const r = await measureOutcomes({ client, db, now: () => now, log: () => {} });
    expect(r.measured).toBe(1);
    expect(listValidationRows(db, 7)[0]!.roi).toBeNull();
    expect(listDueCandidates(db, now, [7], margin)).toEqual([]);
  });

  it('n\'enregistre pas une mesure dont l\'historique s\'arrête avant l\'échéance : elle sera retentée', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const client = fakeClient({ '0xa': pnl([0, 100], [6.9, 150]) }); // dernier point avant l'échéance (7 j)
    const now = T0 + 7 * DAY + margin;
    const r = await measureOutcomes({ client, db, now: () => now, log: () => {} });
    expect(r.measured).toBe(0);
    expect(listDueCandidates(db, now, [7], margin).map((d) => d.address)).toEqual(['0xa']);
  });

  it('abandonne cette attente après 3 jours et enregistre « non mesurable »', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const client = fakeClient({ '0xa': pnl([0, 100], [6.9, 150]) });
    const now = T0 + 10 * DAY + margin + 1;
    const r = await measureOutcomes({ client, db, now: () => now, log: () => {} });
    expect(r.measured).toBe(1);
    expect(listDueCandidates(db, now, [7], margin)).toEqual([]);
  });

  it('donne le même ROI quelle que soit l\'origine du gain cumulé de la fenêtre téléchargée', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa')]);
    const decalee = pnl([0, 5100], [6.75, 5150], [7.25, 5250]); // même série, origine décalée de 5 000
    await measureOutcomes({ client: fakeClient({ '0xa': decalee }), db, now: () => T0 + 7 * DAY + margin, log: () => {} });
    expect(listValidationRows(db, 7)[0]!.roi).toBeCloseTo(0.1); // (200 − 100) / 1000
  });

  it('abandonne en « non mesurable » une adresse qui reste en erreur 3 jours après l\'échéance', async () => {
    const db = openDb(':memory:');
    insertCandidates(db, [cand('0xa'), cand('0xb', { rawRank: 2 })]);
    const client = fakeClient({ '0xa': new Error('HTTP 500'), '0xb': FULL });
    const now = T0 + 10 * DAY + margin + 1;
    const r = await measureOutcomes({ client, db, now: () => now, log: () => {} });
    expect(r.failed).toBe(1);
    expect(listDueCandidates(db, now, [7], margin)).toEqual([]);
    expect(listValidationRows(db, 7).find((x) => x.address === '0xa')!.roi).toBeNull();
  });
});
