import { describe, expect, it } from 'vitest';
import {
  ADVICE_SCHEMA, adviceSaved, buildAdvicePrompt, orderResult, parseAdvice, reportedMode, summarizeAdvice, type AdviceRecord,
} from '../src/copy';

const HOUR = 3_600_000;
const rec = (o: Partial<AdviceRecord> = {}): AdviceRecord => ({
  time: 0, coin: 'BTC', sz: 0.02, valueUsd: 1000, refPx: 50_000, decision: 'ignorer', factor: 0, reason: 'r',
  failure: null, durationMs: 5000, mode: 'observation', px1h: null, px24h: null, ...o,
});

describe('avis de l’agent', () => {
  it('résume l’ordre, le marché, le compte, les traders et le journal', () => {
    const p = buildAdvicePrompt({
      coin: 'BTC', side: 'long', orderUsd: 1200, positionBeforeUsd: 0, positionAfterUsd: 1200,
      equity: 10_000, exposure: 30_000, marginLevel: 450, dayPnlPct: -0.012,
      fundingHourly: 0.000013, depthUsd: 2_500_000, slippageUsd: 0.6,
      traders: [{ rank: 3, share: 0.62, accountValue: 1_200_000, leverage: 4.1, roi30d: 0.12, winRate: 0.58, maxDrawdown: 0.18 }],
      journal: ['10:02 Entrée de #3 0x12…ab dans la copie'],
    });
    expect(p).toContain('achat de 1');
    expect(p).toContain('sur BTC');
    expect(p).toContain('(12 % de l\'équité)');
    expect(p).toContain('0,0013 % par heure');
    expect(p).toContain('exposition 3,0×');
    expect(p).toContain('résultat du jour -1,2 %');
    expect(p).toContain('- #3 : part 62 %');
    expect(p).toContain('levier 4,1×, ROI 30 j +12,0 %, réussite 58 %, drawdown 18 %');
    expect(p).toContain('- 10:02 Entrée de #3');
  });

  it('impose un schéma de réponse à trois champs', () => {
    expect(ADVICE_SCHEMA.required).toEqual(['decision', 'facteur', 'raison']);
    expect(ADVICE_SCHEMA.properties.decision.enum).toEqual(['copier', 'réduire', 'ignorer']);
  });

  it('lit la réponse et écarte une réponse invalide', () => {
    expect(parseAdvice({ decision: 'copier', facteur: 0.3, raison: ' rien ' })).toEqual({ decision: 'copier', factor: 1, reason: 'rien' });
    expect(parseAdvice({ decision: 'ignorer', facteur: 1, raison: 'carnet mince' })).toEqual({ decision: 'ignorer', factor: 0, reason: 'carnet mince' });
    expect(parseAdvice({ decision: 'réduire', facteur: 0.5, raison: 'x' })).toEqual({ decision: 'réduire', factor: 0.5, reason: 'x' });
    expect(parseAdvice({ decision: 'réduire', facteur: 1, raison: 'x' })!.factor).toBe(0.9);
    expect(parseAdvice({ decision: 'réduire', facteur: 0, raison: 'x' })!.factor).toBe(0.1);
    expect(parseAdvice({ decision: 'réduire', raison: 'x' })).toBeNull();
    expect(parseAdvice({ decision: 'vendre', facteur: 1, raison: 'x' })).toBeNull();
    expect(parseAdvice({ decision: 'copier', facteur: 1, raison: '' })).toBeNull();
    expect(parseAdvice('copier')).toBeNull();
    expect(parseAdvice({ decision: 'copier', facteur: 1, raison: 'a'.repeat(900) })!.reason).toHaveLength(600);
  });

  it('chiffre ce que l’ordre aurait donné et ce que le veto a évité', () => {
    // achat de 0,02 BTC à 50 000 $, frais 0,045 % : 0,45 $
    expect(orderResult(rec(), 49_000, 0.00045)).toBeCloseTo(-20.45);
    expect(orderResult(rec(), null, 0.00045)).toBeNull();
    expect(orderResult(rec(), 0, 0.00045)).toBeNull();
    expect(adviceSaved(rec(), 49_000, 0.00045)).toBeCloseTo(20.45);
    expect(adviceSaved(rec({ decision: 'réduire', factor: 0.5 }), 49_000, 0.00045)).toBeCloseTo(10.225);
    expect(adviceSaved(rec({ decision: 'ignorer' }), 51_000, 0.00045)).toBeCloseTo(-19.55);
    expect(adviceSaved(rec({ decision: 'copier', factor: 1 }), 49_000, 0.00045)).toBeNull();
    expect(adviceSaved(rec({ decision: null, failure: 'délai' }), 49_000, 0.00045)).toBeNull();
  });

  it('chiffre aussi une vente (position short)', () => {
    // vente de 0,02 BTC à 50 000 $ : le prix baisse, l'ordre gagne ; frais 0,45 $
    const short = rec({ sz: -0.02 });
    expect(orderResult(short, 49_000, 0.00045)).toBeCloseTo(19.55);
    expect(orderResult(short, 51_000, 0.00045)).toBeCloseTo(-20.45);
    expect(adviceSaved(short, 51_000, 0.00045)).toBeCloseTo(20.45); // le veto a évité une perte
    expect(adviceSaved(short, 49_000, 0.00045)).toBeCloseTo(-19.55); // le veto a fait manquer un gain
  });

  it('filtre le bilan par mode', () => {
    const now = 100 * HOUR;
    const rows = [
      rec({ time: now - HOUR, mode: 'observation', px1h: 49_000 }),
      rec({ time: now - HOUR, mode: 'actif', decision: 'copier', factor: 1 }),
      rec({ time: now - 2 * HOUR, mode: 'actif', px1h: 51_000 }),
    ];
    const obs = summarizeAdvice(rows, 0.00045, now, 'observation');
    expect(obs.count).toBe(1);
    expect(obs.h1.n).toBe(1);
    expect(obs.h1.avoided).toBeCloseTo(20.45);
    const act = summarizeAdvice(rows, 0.00045, now, 'actif');
    expect(act.count).toBe(2);
    expect(act.byDecision).toEqual({ copier: 1, réduire: 0, ignorer: 1 });
    expect(act.h1.missed).toBeCloseTo(19.55);
    expect(summarizeAdvice(rows, 0.00045, now).count).toBe(3);
  });

  it('le bilan montre le mode configuré, observation quand l’agent est coupé', () => {
    expect(reportedMode('actif')).toBe('actif');
    expect(reportedMode('observation')).toBe('observation');
    expect(reportedMode('off')).toBe('observation');
  });

  it('fait le bilan des avis', () => {
    const now = 100 * HOUR;
    const s = summarizeAdvice([
      rec({ time: now - HOUR, px1h: 49_000 }),
      rec({ time: now - 2 * HOUR, px1h: 51_000, px24h: null }),
      rec({ time: now - 30 * HOUR, decision: 'copier', factor: 1, px1h: 49_000, px24h: 49_000, durationMs: 7000 }),
      rec({ time: now - 3 * HOUR, decision: null, factor: null, reason: null, failure: 'délai', durationMs: 30_000 }),
    ], 0.00045, now);
    expect(s.count).toBe(4);
    expect(s.count24h).toBe(3);
    expect(s.failures24h).toBe(1);
    expect(s.byDecision).toEqual({ copier: 1, réduire: 0, ignorer: 2 });
    expect(s.avgDurationMs).toBeCloseTo((5000 + 5000 + 7000 + 30_000) / 4);
    expect(s.h1.n).toBe(2);
    expect(s.h1.avoided).toBeCloseTo(20.45);
    expect(s.h1.missed).toBeCloseTo(19.55);
    expect(s.h1.net).toBeCloseTo(0.9);
    expect(s.h24).toEqual({ avoided: 0, missed: 0, net: 0, n: 0 });
  });
});
