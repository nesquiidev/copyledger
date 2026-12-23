import { describe, expect, it } from 'vitest';
import { btcPrices, compareToBtc, formatDossier, type DossierInput } from '../src/copy';

const DAY = 86_400_000;
const eq = (time: number, equity: number) => ({ time, equity });
const order = (time: number, coin: string, midPx: number) => ({ time, coin, midPx });

describe('dossier : prix du BTC tirés des ordres du témoin', () => {
  it('garde le BTC avec un prix positif, trié par date', () => {
    expect(btcPrices([
      order(2 * DAY, 'BTC', 110), order(0, 'BTC', 100), order(DAY, 'ETH', 3_000), order(DAY, 'BTC', 0),
    ])).toEqual([eq(0, 100), eq(2 * DAY, 110)]);
  });
});

describe('dossier : comparaison au BTC gardé', () => {
  const btc = [eq(0, 100), eq(DAY, 80), eq(2 * DAY, 110)];
  const demo = [eq(0, 1_000), eq(DAY, 900), eq(2 * DAY, 1_200)];

  it('mesure rendements et pires baisses sur la même période, BTC en control', () => {
    const [r] = compareToBtc(btc, [{ label: '100 $', equity: demo }]);
    expect(r?.label).toBe('100 $');
    expect(r?.result?.from).toBe(0);
    expect(r?.result?.days).toBeCloseTo(2, 6);
    expect(r?.result?.demo.returnPct).toBeCloseTo(20, 6);
    expect(r?.result?.control.returnPct).toBeCloseTo(10, 6);
    expect(r?.result?.demo.maxDrawdownPct).toBeCloseTo(10, 6);
    expect(r?.result?.control.maxDrawdownPct).toBeCloseTo(20, 6);
  });

  it('raccourcit la période quand les ordres BTC s\'arrêtent avant la fin', () => {
    const longer = [...demo, eq(3 * DAY, 100)];
    const [r] = compareToBtc(btc, [{ label: '100 $', equity: longer }]);
    expect(r?.result?.days).toBeCloseTo(2, 6);
    expect(r?.result?.demo.returnPct).toBeCloseTo(20, 6);
    const t = formatDossier({
      generatedAt: 3 * DAY, decisionDate: '2027-01-16', accounts: [], placebo: '', validation: '',
      agents: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } }, btc: [r!],
    });
    expect(t).toContain('| 100 $ | 1970-01-01 00:00 | 1970-01-03 00:00 | 2,0 |'); // fin au dernier ordre BTC, pas au jour 3
  });

  it('resserre la période sur les prix BTC clairsemés, à plus de 10 min des bords de l\'équité', () => {
    const MIN = 60_000;
    // Relevés chaque minute de 0 à 120 ; hors de la période 30 → 90, les valeurs fausseraient le rendement.
    const equity = Array.from({ length: 121 }, (_, m) => eq(m * MIN, m < 30 ? 500 : m < 90 ? 1_000 : m === 90 ? 1_200 : 100));
    const sparse = [eq(-30 * MIN, 50), eq(30 * MIN, 100), eq(60 * MIN, 80), eq(90 * MIN, 110)];
    const r = compareToBtc(sparse, [{ label: '100 $', equity }])[0]?.result;
    expect(r?.from).toBe(30 * MIN);
    expect(r!.from + r!.days * DAY).toBeCloseTo(90 * MIN, 3);
    expect(r?.demo.returnPct).toBeCloseTo(20, 6); // 1 000 → 1 200
    expect(r?.control.returnPct).toBeCloseTo(10, 6); // 100 → 110
  });

  it('rend null sans ordre BTC', () => {
    expect(compareToBtc(btcPrices([order(0, 'ETH', 3_000)]), [{ label: '100 $', equity: demo }]))
      .toEqual([{ label: '100 $', result: null }]);
  });
});

describe('dossier : section « Face au BTC gardé sur la même période »', () => {
  const input: DossierInput = {
    generatedAt: Date.UTC(2026, 11, 22), decisionDate: '2027-01-16', accounts: [],
    placebo: '', validation: '', agents: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } },
  };
  const title = '## Face au BTC gardé sur la même période';

  it('pas de section sans btc ou avec une liste vide', () => {
    expect(formatDossier(input)).not.toContain(title);
    expect(formatDossier({ ...input, btc: [] })).not.toContain(title);
  });

  it('écrit la ligne avec le début et la fin, et signale un compte sans résultat', () => {
    const t = formatDossier({ ...input, btc: [
      { label: '100 $', result: {
        from: Date.UTC(2026, 11, 18, 9, 5), days: 3,
        control: { returnPct: 10, maxDrawdownPct: 20 }, demo: { returnPct: 20, maxDrawdownPct: 10 },
      } },
      { label: 'neuf', result: null },
    ] });
    expect(t).toContain(title);
    expect(t).toContain('| 100 $ | 2026-12-18 09:05 | 2026-12-21 09:05 | 3,0 | +20,0 % | +10,0 % | +10,0 pts | 10,0 % | 20,0 % |');
    expect(t).toContain('neuf : pas assez de relevés communs avec le BTC.');
    expect(t).not.toContain('| neuf |');
    expect(t.indexOf(title)).toBeGreaterThan(t.indexOf('## Les comptes'));
    expect(t.indexOf(title)).toBeLessThan(t.indexOf('## Coûts et activité'));
  });
});
