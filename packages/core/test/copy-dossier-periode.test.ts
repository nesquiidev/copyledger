import { describe, expect, it } from 'vitest';
import { formatDossier, samePeriod, type DossierInput, type SamePeriod } from '../src/copy';

const DAY = 86_400_000;
const eq = (time: number, equity: number) => ({ time, equity });

describe('dossier : samePeriod (démo et témoin sur les mêmes relevés)', () => {
  // Témoin plus ancien et qui finit plus tard : ses relevés hors période ne comptent pas.
  const control = [eq(0, 20_000), eq(2 * DAY, 10_000), eq(3 * DAY, 9_000), eq(4 * DAY, 11_000), eq(5 * DAY, 500)];
  const demo = [eq(2 * DAY, 100), eq(3 * DAY, 120), eq(4 * DAY, 90)];

  it('borne la période des deux côtés et mesure depuis le premier relevé commun', () => {
    const r = samePeriod(control, demo);
    expect(r?.from).toBe(2 * DAY);
    expect(r?.days).toBeCloseTo(2, 6);
    expect(r?.control.returnPct).toBeCloseTo(10, 6); // 10 000 → 11 000
    expect(r?.control.maxDrawdownPct).toBeCloseTo(10, 6); // 10 000 → 9 000
    expect(r?.demo.returnPct).toBeCloseTo(-10, 6); // 100 → 90
    expect(r?.demo.maxDrawdownPct).toBeCloseTo(25, 6); // 120 → 90
  });

  const H = 3_600_000;

  it('resserre le début après un trou au bord d\'une série', () => {
    const r = samePeriod(
      [eq(0, 500), eq(H, 800), eq(2 * H, 1_000), eq(3 * H, 1_050), eq(4 * H, 1_100)],
      [eq(-H, 50), eq(2 * H, 100), eq(3 * H, 110), eq(4 * H, 90)],
    );
    expect(r?.from).toBe(2 * H);
    expect(r?.days).toBeCloseTo(2 / 24, 6);
    expect(r?.control.returnPct).toBeCloseTo(10, 6); // 1 000 → 1 100
    expect(r?.demo.returnPct).toBeCloseTo(-10, 6); // 100 → 90
  });

  it('resserre la fin après un trou au bord d\'une série', () => {
    const r = samePeriod(
      [eq(0, 1_000), eq(H, 1_100), eq(2 * H, 1_200), eq(3 * H, 1_500), eq(4 * H, 2_000)],
      [eq(0, 100), eq(H, 105), eq(2 * H, 110), eq(5 * H, 300)],
    );
    expect(r?.from).toBe(0);
    expect(r?.days).toBeCloseTo(2 / 24, 6);
    expect(r?.control.returnPct).toBeCloseTo(20, 6); // 1 000 → 1 200
    expect(r?.demo.returnPct).toBeCloseTo(10, 6); // 100 → 110
  });

  it('rend null sans recouvrement, avec un seul relevé commun ou un premier relevé nul', () => {
    expect(samePeriod([eq(0, 1), eq(DAY, 1)], [eq(2 * DAY, 1), eq(3 * DAY, 1)])).toBeNull();
    expect(samePeriod([eq(0, 1), eq(2 * DAY, 1)], [eq(2 * DAY, 1), eq(3 * DAY, 1)])).toBeNull();
    expect(samePeriod([], demo)).toBeNull();
    expect(samePeriod(control, [eq(2 * DAY, 0), eq(3 * DAY, 100)])).toBeNull();
  });
});

describe('dossier : section « À période égale avec le témoin »', () => {
  const input: DossierInput = {
    generatedAt: Date.UTC(2026, 11, 22), decisionDate: '2027-01-16', accounts: [],
    placebo: '', validation: '', agents: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } },
  };
  const result: SamePeriod = {
    from: Date.UTC(2026, 11, 18, 9, 5), days: 4,
    control: { returnPct: -12.5, maxDrawdownPct: 20 }, demo: { returnPct: -2.3, maxDrawdownPct: 8.4 },
  };
  const title = '## À période égale avec le témoin (10 000 $)';

  it('écrit la ligne avec l\'écart en points, entre les comptes et les coûts', () => {
    const t = formatDossier({ ...input, comparisons: { controlLabel: '10 000 $', demos: [{ label: '100 $', result }, { label: 'neuf', result: null }] } });
    expect(t).toContain('| 100 $ | 2026-12-18 09:05 | 4,0 | −2,3 % | −12,5 % | +10,2 pts | 8,4 % | 20,0 % |');
    expect(t).toContain('chacune est ici comparée au témoin sur la même période.');
    expect(t).toContain('neuf : pas de période commune avec le témoin.');
    expect(t).not.toContain('| neuf |');
    expect(t.indexOf(title)).toBeGreaterThan(t.indexOf('## Les comptes'));
    expect(t.indexOf(title)).toBeLessThan(t.indexOf('## Coûts et activité'));
  });

  it('pas de tableau vide quand aucune démo n\'a de période commune', () => {
    const t = formatDossier({ ...input, comparisons: { controlLabel: '10 000 $', demos: [{ label: '100 $', result: null }] } });
    expect(t).toContain(title);
    expect(t).toContain('100 $ : pas de période commune avec le témoin.');
    expect(t).not.toContain('Rendement témoin');
    expect(t).not.toContain('| Compte | Depuis');
  });

  it('pas de section sans comparaison', () => {
    expect(formatDossier(input)).not.toContain('À période égale');
    expect(formatDossier({ ...input, comparisons: { controlLabel: '10 000 $', demos: [] } })).not.toContain('À période égale');
  });
});
