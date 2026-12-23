import { describe, expect, it } from 'vitest';
import { formatPlacebo, placeboCheck, placeboToNotify, PLACEBO_MIN_POOL, PLACEBO_MIN_VETOS, type AdviceRecord, type WatchRecord } from '../src/copy';

const DAY = 86_400_000;

const adv = (o: Partial<AdviceRecord> = {}): AdviceRecord => ({
  time: 1000, coin: 'BTC', sz: -0.02, valueUsd: 1000, refPx: 50_000, decision: 'copier', factor: 1, reason: 'r',
  failure: null, durationMs: 5000, mode: 'observation', px1h: null, px24h: 50_000, ...o,
});
const veto = (o: Partial<AdviceRecord> = {}) => adv({ decision: 'réduire', factor: 0.5, ...o });
const wat = (o: Partial<WatchRecord> = {}): WatchRecord => ({
  time: 2000, kind: 'wallet', target: '0xabc', valueBefore: null, valueProposed: null, reason: 'r',
  verdict: 'valider', verdictReason: 'v', failure: null, haikuMs: 1, opusMs: 1, mode: 'observation',
  status: 'observée', appliedAt: null, cancelledAt: null, positionsJson: '[]', result24h: -30, measure: 'ok', ...o,
});

describe('contrôle placebo : placeboCheck', () => {
  it('ne mesure rien sans veto mesuré', () => {
    const r = placeboCheck([adv()], [], 0);
    expect(r.vetos).toBe(0);
    expect(r.verdict).toBe('trop-peu-de-vetos');
    expect(r.real).toBe(0);
  });

  it('ignore les avis hors observation, sans prix à 24 h ou en échec', () => {
    const r = placeboCheck([
      veto({ mode: 'actif' }), veto({ px24h: null }), veto({ decision: null, factor: null }), veto(),
    ], [], 0);
    expect(r.vetos).toBe(1);
  });

  it('compte le gain réel d\'un veto : short de 0,02 BTC, prix à +2 000 → perte évitée de la moitié', () => {
    // l'ordre entier perdrait 0,02 × 2 000 = 40 $ ; on garde la moitié, donc 20 $ évités
    const r = placeboCheck([veto({ px24h: 52_000 })], [], 0);
    expect(r.real).toBeCloseTo(20, 6);
  });

  it('un placebo de même taille et de même résultat donne le même total : le veto ne se distingue pas du hasard', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ px24h: 52_000 }));
    const copies = Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ px24h: 52_000 }));
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 500, seed: 1 });
    expect(r.poolMin).toBe(PLACEBO_MIN_POOL);
    expect(r.placeboMean).toBeCloseTo(r.real, 6);
    expect(r.shareAtLeastReal).toBe(1);
    expect(r.verdict).toBe('indistinguable');
  });

  it('un veto qui évite une perte alors que les ordres comparables gagnent sort au-dessus du hasard', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ px24h: 52_000 }));
    const copies = Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ px24h: 48_000 }));
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 500, seed: 1 });
    expect(r.real).toBeGreaterThan(0);
    expect(r.placeboMean).toBeLessThan(0);
    expect(r.shareAtLeastReal).toBe(0);
    expect(r.verdict).toBe('au-dessus-du-hasard');
  });

  it('refuse de conclure quand trop peu d\'ordres comparables existent, même avec assez de vetos', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ px24h: 52_000 }));
    const copies = Array.from({ length: PLACEBO_MIN_POOL - 1 }, () => adv({ px24h: 48_000 }));
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 100, seed: 1 });
    expect(r.verdict).toBe('groupe-trop-petit');
  });

  it('compare au rendement par dollar : un petit ordre « copier » reste comparable à un gros veto', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ valueUsd: 5000, sz: -0.1, px24h: 52_000 }));
    const copies = Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ valueUsd: 30, sz: -0.0006, px24h: 52_000 }));
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 200, seed: 1 });
    // veto : 0,1 BTC short, +2 000 → 200 $ de perte sur l'ordre entier, moitié évitée = 100 $ ; même rendement par dollar côté placebo
    expect(r.real).toBeCloseTo(PLACEBO_MIN_VETOS * 100, 6);
    expect(r.placeboMean).toBeCloseTo(r.real, 6);
    expect(r.poolMin).toBe(PLACEBO_MIN_POOL);
  });

  it('écarte les ordres « copier » du côté opposé ou demandés à plus de 24 h du veto', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ time: 10 * DAY }));
    const copies = [
      ...Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ time: 10 * DAY, sz: 0.02 })), // côté opposé
      ...Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ time: 10 * DAY + DAY + 1 })), // trop loin dans le temps
      adv({ time: 10 * DAY - DAY }), // à la limite : comparable
    ];
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 50, seed: 1 });
    expect(r.poolMin).toBe(1);
    expect(r.verdict).toBe('groupe-trop-petit');
  });

  it('écarte les ordres « copier » dont le prix à 24 h est 0 (relevé trop tard)', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, () => veto({ px24h: 52_000 }));
    const copies = Array.from({ length: PLACEBO_MIN_POOL }, () => adv({ px24h: 0 }));
    const r = placeboCheck([...vetos, ...copies], [], 0, { draws: 50, seed: 1 });
    expect(r.candidates).toBe(0);
    expect(r.placeboMean).toBeNull();
  });

  it('est reproductible avec la même graine', () => {
    const vetos = Array.from({ length: PLACEBO_MIN_VETOS }, (_, i) => veto({ px24h: 50_000 + i * 100 }));
    const copies = Array.from({ length: 40 }, (_, i) => adv({ px24h: 48_000 + i * 150 }));
    const a = placeboCheck([...vetos, ...copies], [], 0, { draws: 300, seed: 7 });
    const b = placeboCheck([...vetos, ...copies], [], 0, { draws: 300, seed: 7 });
    expect(a).toEqual(b);
  });

  it('donne le total sans les trois meilleurs vetos', () => {
    const gains = [100, 50, 20, 5, -10];
    // short de 1 unité à 100 : px = 100 + g / 0,5 / 1 pour que « évité » vaille g avec facteur 0,5
    const vetos = gains.map((g) => veto({ sz: -1, refPx: 100, valueUsd: 100, px24h: 100 + (g * 2) }));
    const r = placeboCheck(vetos, [], 0);
    expect(r.real).toBeCloseTo(165, 6);
    expect(r.withoutTop3).toBeCloseTo(-5, 6);
    expect(r.positiveVetos).toBe(4);
  });

  it('compare la veille : propositions validées contre refusées, à 24 h', () => {
    const r = placeboCheck([], [
      wat({ verdict: 'valider', result24h: -100 }),
      wat({ verdict: 'refuser', result24h: -300 }),
      wat({ verdict: 'refuser', result24h: 50 }),
      wat({ verdict: null, result24h: 20 }),
      wat({ verdict: 'refuser', measure: null, result24h: null }),
      wat({ kind: 'reglage', verdict: 'valider', result24h: -999 }),
      wat({ mode: 'actif', verdict: 'valider', result24h: -999 }),
    ], 0);
    expect(r.watch.validated).toEqual({ n: 1, saved: 100 });
    expect(r.watch.refused).toEqual({ n: 2, saved: 250 });
    expect(r.watch.noVerdict).toEqual({ n: 1, saved: -20 });
  });
});

describe('contrôle placebo : formatPlacebo', () => {
  it('annonce le verdict et les limites en français', () => {
    const r = placeboCheck([veto({ px24h: 52_000 })], [], 0);
    const text = formatPlacebo([{ label: '10 000 $', result: r }], 1_800_000_000_000);
    expect(text).toContain('Contrôle placebo');
    expect(text).toContain('10 000 $');
    expect(text).toContain('trop peu de vetos');
  });
});

describe('contrôle placebo : placeboToNotify (une seule alerte par compte)', () => {
  const res = (id: string, verdict: string) => ({ id, label: id, result: { verdict } as never });

  it('prévient quand le verdict devient concluant, jamais sur un verdict non concluant', () => {
    const out = placeboToNotify({}, [res('a', 'au-dessus-du-hasard'), res('b', 'indistinguable'), res('c', 'trop-peu-de-vetos'), res('d', 'groupe-trop-petit')]);
    expect(out.map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('ne reprévient pas un compte déjà prévenu, même si le verdict concluant change ensuite', () => {
    const out = placeboToNotify({ a: 'indistinguable' }, [res('a', 'au-dessus-du-hasard'), res('b', 'indistinguable')]);
    expect(out.map((r) => r.id)).toEqual(['b']);
  });

  it('un ancien état non concluant (écrit par l’ancienne version) ne compte pas comme « prévenu »', () => {
    const out = placeboToNotify({ a: 'trop-peu-de-vetos' }, [res('a', 'indistinguable')]);
    expect(out.map((r) => r.id)).toEqual(['a']);
  });
});
