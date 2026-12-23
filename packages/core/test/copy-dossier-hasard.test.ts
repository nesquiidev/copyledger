import { describe, expect, it } from 'vitest';
import { placeboFacts, type PlaceboResult } from '../src/copy';

const none = { n: 0, saved: 0 };
const result = (o: Partial<PlaceboResult> = {}): PlaceboResult => ({
  vetos: 16, real: 820, positiveVetos: 9, withoutTop3: 94, candidates: 300, poolMin: 25, draws: 5000,
  placeboMean: 1_201, placeboP10: 300, placeboP90: 2_100, shareAtLeastReal: 0.8, verdict: 'trop-peu-de-vetos',
  watch: { validated: none, refused: none, noVerdict: none }, ...o,
});
const noChance = { placeboMean: null, placeboP10: null, placeboP90: null, shareAtLeastReal: null };

describe('dossier : placeboFacts (effet des agents à côté du hasard)', () => {
  it('sans veto : le dit, sans montant ni comparaison', () => {
    expect(placeboFacts(result({ vetos: 0, real: 0, withoutTop3: 0, poolMin: null, ...noChance }))).toEqual(['Aucun veto mesuré.']);
  });

  it('cas complet : effet réel, sans les 3 meilleurs, hasard', () => {
    expect(placeboFacts(result())).toEqual([
      'Effet réel de 16 vetos : +820 $ ; sans les 3 meilleurs : +94 $.',
      'Des réductions de même montant tirées au hasard auraient fait en moyenne +1 201 $ ; 80 % des tirages sont au moins aussi bons que les vetos.',
    ]);
  });

  it('3 vetos ou moins : pas de « sans les 3 meilleurs », montant négatif avec « − »', () => {
    expect(placeboFacts(result({ vetos: 3, real: -45, withoutTop3: 0 }))[0]).toBe('Effet réel de 3 vetos : −45 $.');
  });

  it('à partir de 4 vetos : « sans les 3 meilleurs » apparaît', () => {
    expect(placeboFacts(result({ vetos: 4, real: 60, withoutTop3: -5 }))[0]).toBe('Effet réel de 4 vetos : +60 $ ; sans les 3 meilleurs : −5 $.');
  });

  it('un seul veto : accords au singulier', () => {
    const f = placeboFacts(result({ vetos: 1, real: 12, poolMin: 1 }));
    expect(f[0]).toBe('Effet réel de 1 veto : +12 $.');
    expect(f[1]).toContain('aussi bons que le veto.');
    expect(f[2]).toBe('Comparaison fragile : un veto n\'a que 1 ordre comparable (20 attendus).');
  });

  it('trop peu d\'ordres comparables : la comparaison est dite fragile', () => {
    expect(placeboFacts(result({ poolMin: 4 }))).toContain('Comparaison fragile : un veto n\'a que 4 ordres comparables (20 attendus).');
    expect(placeboFacts(result({ poolMin: 20 })).join(' ')).not.toContain('fragile');
  });

  it('placebo impossible : le dit', () => {
    expect(placeboFacts(result({ poolMin: 0, ...noChance }))).toEqual([
      'Effet réel de 16 vetos : +820 $ ; sans les 3 meilleurs : +94 $.',
      'Comparaison au hasard impossible : pas assez d\'ordres « copier » comparables.',
    ]);
  });

  it('veille : total, nombre de cas et moyenne, sans division par zéro', () => {
    const f = placeboFacts(result({ watch: { validated: { n: 4, saved: -1_000 }, refused: none, noVerdict: none } }));
    expect(f.at(-1)).toBe('Veille, ce qu\'écarter le trader 24 h aurait évité (+) ou fait manquer (−). Propositions validées par Opus : −1 000 $ sur 4 cas (−250 $ par cas) ; refusées : aucune.');
    expect(f.join(' ')).not.toMatch(/NaN|Infinity/);
  });

  it('veille : les refusées aussi, même sans veto', () => {
    const f = placeboFacts(result({ vetos: 0, poolMin: null, ...noChance, watch: { validated: none, refused: { n: 2, saved: 1_791 }, noVerdict: none } }));
    expect(f).toEqual([
      'Aucun veto mesuré.',
      'Veille, ce qu\'écarter le trader 24 h aurait évité (+) ou fait manquer (−). Propositions validées par Opus : aucune ; refusées : +1 791 $ sur 2 cas (+896 $ par cas).',
    ]);
  });
});
