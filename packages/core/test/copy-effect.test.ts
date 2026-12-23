import { describe, expect, it } from 'vitest';
import { agentEffect, effectView, withAgentEffect, type AdviceRecord, type EffectEvent, type EffectSummary, type WatchRecord } from '../src/copy';

const DAY = 86_400_000;

const adv = (o: Partial<AdviceRecord> = {}): AdviceRecord => ({
  time: 1000, coin: 'BTC', sz: 0.02, valueUsd: 1000, refPx: 50_000, decision: 'réduire', factor: 0.5, reason: 'r',
  failure: null, durationMs: 5000, mode: 'observation', px1h: null, px24h: 49_000, ...o,
});

const wat = (o: Partial<WatchRecord> = {}): WatchRecord => ({
  time: 2000, kind: 'wallet', target: '0xabc', valueBefore: null, valueProposed: null, reason: 'r',
  verdict: 'valider', verdictReason: 'v', failure: null, haikuMs: 1, opusMs: 1, mode: 'observation',
  status: 'observée', appliedAt: null, cancelledAt: null, positionsJson: '[]', result24h: -30, measure: 'ok', ...o,
});

describe('effet des agents : agentEffect', () => {
  it('ne donne rien sans événement', () => {
    const s = agentEffect([], [], 0);
    expect(s.events).toEqual([]);
    expect(s.net).toBe(0);
    expect(s.byAgent).toEqual({ superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } });
    expect([s.pending, s.unmeasurable, s.measured]).toEqual([0, 0, 0]);
  });

  it('compte une perte évitée par un « réduire », à l\'heure de l\'événement + 24 h', () => {
    // achat de 0,02 BTC à 50 000, prix à 24 h : 49 000 → l'ordre entier aurait perdu 20 $ ; on en garde la moitié, donc 10 $ évités
    const s = agentEffect([adv()], [], 0);
    expect(s.events).toEqual([{ agent: 'superviseur', time: 1000 + DAY, saved: 10 }]);
    expect(s.net).toBe(10);
    expect(s.byAgent.superviseur).toEqual({ net: 10, n: 1 });
  });

  it('compte un gain manqué par un « ignorer »', () => {
    // le prix monte à 51 000 : l'ordre entier aurait gagné 20 $, tout est manqué
    const s = agentEffect([adv({ decision: 'ignorer', factor: 0, px24h: 51_000 })], [], 0);
    expect(s.net).toBe(-20);
    expect(s.measured).toBe(1);
  });

  it('additionne superviseur et veille et trie les événements par heure', () => {
    const s = agentEffect([adv({ time: 5000 })], [wat({ time: 2000, result24h: -30 })], 0);
    expect(s.events.map((e) => [e.agent, e.time, e.saved])).toEqual([
      ['veille', 2000 + DAY, 30],
      ['superviseur', 5000 + DAY, 10],
    ]);
    expect(s.net).toBe(40);
    expect(s.byAgent.veille).toEqual({ net: 30, n: 1 });
  });

  it('distingue « en attente » (prix pas encore relevé) et « non mesurable » (prix relevé trop tard)', () => {
    const s = agentEffect([adv({ px24h: null }), adv({ px24h: 0 })], [], 0);
    expect(s.pending).toBe(1);
    expect(s.unmeasurable).toBe(1);
    expect(s.measured).toBe(0);
    expect(s.net).toBe(0);
  });

  it('ignore « copier », les avis sans décision et les avis en mode actif', () => {
    const s = agentEffect([
      adv({ decision: 'copier', factor: 1 }),
      adv({ decision: null, factor: null, failure: 'échec' }),
      adv({ mode: 'actif' }),
    ], [], 0);
    expect([s.measured, s.pending, s.unmeasurable]).toEqual([0, 0, 0]);
  });

  it('veille : mesure à relever = en attente, « non mesurable » = hors total', () => {
    const s = agentEffect([], [wat({ measure: null, result24h: null }), wat({ measure: 'non mesurable', result24h: null })], 0);
    expect(s.pending).toBe(1);
    expect(s.unmeasurable).toBe(1);
    expect(s.measured).toBe(0);
  });

  it('veille : ignore les propositions refusées, les réglages et le mode actif', () => {
    const s = agentEffect([], [
      wat({ verdict: 'refuser', status: 'refusée' }),
      wat({ kind: 'reglage', target: 'coinShare' }),
      wat({ mode: 'actif', status: 'appliquée' }),
    ], 0);
    expect([s.measured, s.pending, s.unmeasurable]).toEqual([0, 0, 0]);
  });

  it('une perte pour la veille (trader écarté qui aurait gagné) compte en négatif', () => {
    const s = agentEffect([], [wat({ result24h: 12 })], 0);
    expect(s.net).toBe(-12);
  });
});

describe('effet des agents : withAgentEffect', () => {
  const pts = [0, 10, 20, 30].map((time) => ({ time, value: 100 }));

  it('ajoute à l\'équité le cumul des événements déjà mesurés (heure comprise), même passés dans le désordre', () => {
    const events: EffectEvent[] = [
      { agent: 'veille', time: 25, saved: -2 },
      { agent: 'superviseur', time: 10, saved: 5 },
    ];
    expect(withAgentEffect(pts, events).map((p) => p.withAgents)).toEqual([100, 105, 105, 103]);
  });

  it('sans événement, la valeur « avec agents » égale l\'équité', () => {
    expect(withAgentEffect(pts, []).map((p) => p.withAgents)).toEqual([100, 100, 100, 100]);
  });

  it('garde time et value et ne modifie pas les points reçus', () => {
    const out = withAgentEffect(pts, [{ agent: 'veille', time: 0, saved: 1 }]);
    expect(out[0]).toEqual({ time: 0, value: 100, withAgents: 101 });
    expect(pts[0]).toEqual({ time: 0, value: 100 });
  });

  it('une liste de points vide donne une liste vide', () => {
    expect(withAgentEffect([], [{ agent: 'veille', time: 0, saved: 1 }])).toEqual([]);
  });
});

describe('effet des agents : effectView', () => {
  const summary = (o: Partial<EffectSummary> = {}): EffectSummary => ({
    events: [], net: 0, byAgent: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } },
    pending: 0, unmeasurable: 0, measured: 0, ...o,
  });

  it('ne trace pas la ligne sans événement mesuré ni quand le net est nul', () => {
    expect(effectView(summary(), 10_000).showLine).toBe(false);
    expect(effectView(summary({ measured: 3, net: 0 }), 10_000).showLine).toBe(false);
  });

  it('trace la ligne dès qu\'un événement est mesuré et que le net n\'est pas nul', () => {
    expect(effectView(summary({ measured: 1, net: 12 }), 10_000).showLine).toBe(true);
    expect(effectView(summary({ measured: 1, net: -12 }), 10_000).showLine).toBe(true);
  });

  it('rapporte le net au capital de départ, et donne null si le capital est nul', () => {
    expect(effectView(summary({ measured: 1, net: 250 }), 10_000).netPct).toBeCloseTo(0.025);
    expect(effectView(summary({ measured: 1, net: 250 }), 0).netPct).toBeNull();
  });

  it('prévient d\'un échantillon trop petit sous 20 événements mesurés, plus à 20', () => {
    const small = effectView(summary({ measured: 19 }), 100).warnings.join('\n');
    const enough = effectView(summary({ measured: 20 }), 100).warnings.join('\n');
    expect(small).toContain('Moins de 20 événements mesurés : échantillon trop petit pour conclure.');
    expect(enough).not.toContain('échantillon trop petit');
  });

  it('garde toujours les trois avertissements permanents', () => {
    for (const measured of [0, 19, 20, 100]) {
      const w = effectView(summary({ measured }), 100).warnings.join('\n');
      expect(w).toContain('Estimation : suppose que la part réduite ou écartée n\'aurait pas été rouverte plus tard par le rééquilibrage.');
      expect(w).toContain('Les effets du superviseur et de la veille peuvent se recouvrir.');
      expect(w).toContain('Seuls les avis et propositions en mode observation sont comptés.');
    }
  });
});
