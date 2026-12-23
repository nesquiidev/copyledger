import { describe, expect, it } from 'vitest';
import { costPctPer30Days, dailyResults, equityGaps, formatDossier, samePeriod, type DossierAccount } from '../src/copy';

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const eq = (time: number, equity: number) => ({ time, equity });

describe('dossier : costPctPer30Days (frais et glissement rapportés au capital)', () => {
  it('ramène les coûts à 30 jours et au capital de départ', () => {
    expect(costPctPer30Days({ fees: 1, slippage: 0.2, days: 6 }, 100)).toBeCloseTo(6, 9); // 1,20 $ en 6 j → 6 $ en 30 j
    expect(costPctPer30Days({ fees: 100, slippage: 50, days: 30 }, 10_000)).toBeCloseTo(1.5, 9);
  });

  it('rend null sous un jour de données ou sans capital', () => {
    expect(costPctPer30Days({ fees: 1, slippage: 0, days: 0.9 }, 100)).toBeNull();
    expect(costPctPer30Days({ fees: 1, slippage: 0, days: 0 }, 100)).toBeNull();
    expect(costPctPer30Days({ fees: 1, slippage: 0, days: 5 }, 0)).toBeNull();
  });
});

describe('dossier : dailyResults (jours gagnants et perdants, UTC)', () => {
  it('compare la clôture de chaque jour complet à celle de la veille', () => {
    const r = dailyResults([
      eq(12 * H, 100), eq(23 * H, 200), // premier jour, entamé : sert seulement de clôture de départ
      eq(DAY + H, 500), eq(DAY + 23 * H, 220), // +10 %
      eq(2 * DAY + 23 * H, 165), // −25 %
      eq(3 * DAY + 23 * H, 165), // nul
      eq(4 * DAY + H, 1), // jour en cours : ignoré
    ]);
    expect(r).toMatchObject({ days: 3, wins: 1, losses: 1, worst: { day: 2 * DAY } });
    expect(r.worst?.pct).toBeCloseTo(-25, 9);
    expect(r.best?.day).toBe(DAY);
    expect(r.best?.pct).toBeCloseTo(10, 9);
  });

  it('un jour sans relevé n\'est pas compté, ni celui qui le suit', () => {
    const r = dailyResults([eq(23 * H, 100), eq(2 * DAY + 23 * H, 50), eq(3 * DAY + 23 * H, 55), eq(4 * DAY, 55)]);
    expect(r).toMatchObject({ days: 1, wins: 1, losses: 0 });
    expect(r.best?.day).toBe(3 * DAY);
  });

  it('sans jour complet : rien', () => {
    const none = { days: 0, wins: 0, losses: 0, worst: null, best: null };
    expect(dailyResults([])).toEqual(none);
    expect(dailyResults([eq(0, 100), eq(H, 90)])).toEqual(none);
    expect(dailyResults([eq(0, 100), eq(DAY + H, 90)])).toEqual(none);
    expect(dailyResults([eq(0, 0), eq(DAY, 90), eq(2 * DAY, 90)])).toEqual(none); // veille à zéro : pas de pourcentage
  });
});

describe('dossier : samePeriod, période vide', () => {
  it('rend null si la fin ne dépasse pas le début', () => {
    // Tous les relevés au même instant : aucune durée à comparer.
    expect(samePeriod([eq(0, 1), eq(0, 2)], [eq(0, 1), eq(0, 2)])).toBeNull();
  });
});

describe('dossier : mise en forme des coûts, des jours et des trous récents', () => {
  const account = (o: Partial<DossierAccount> = {}): DossierAccount => ({
    label: '100 $', startingCapital: 100,
    performance: { finalEquity: 85, returnPct: -15, peakEquity: 111, maxDrawdownPct: 24, days: 6, orders: 150, volume: 2_500, fees: 1, slippage: 0.2, funding: 0.05 },
    gaps: { short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 6 * DAY, openMs: 0, moveUsd: 0, worstMoveUsd: 0 },
    recentGaps: { short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 2 * DAY, openMs: 0, moveUsd: 0, worstMoveUsd: 0 },
    daily: { days: 5, wins: 2, losses: 3, worst: { day: Date.UTC(2026, 11, 19), pct: -7.84 }, best: { day: Date.UTC(2026, 11, 15), pct: 4.2 } },
    stops: 1, exposure: 2, ...o,
  });
  const text = (a: DossierAccount, agentsAccount?: string) => formatDossier({
    generatedAt: Date.UTC(2026, 11, 22), decisionDate: '2027-01-16', accounts: [a], placebo: '', validation: '',
    agents: { superviseur: { net: 0, n: 0 }, veille: { net: 0, n: 0 } }, agentsAccount,
  });

  it('ajoute le coût sur 30 jours au tableau des coûts', () => {
    expect(text(account())).toContain('| 1,00 $ | 0,20 $ | 6,0 % | +0,05 $ | 1 |');
    expect(text(account({ performance: { ...account().performance, days: 0.5 } }))).toContain('| 0,20 $ | — |');
  });

  it('donne les jours gagnants et perdants, le pire et le meilleur', () => {
    const t = text(account());
    expect(t).toContain('## Jour par jour');
    expect(t).toContain('| 100 $ | 5 | 2 | 3 | −7,8 % (19/12) | +4,2 % (15/12) |');
    expect(text(account({ daily: dailyResults([]) }))).toContain('| 100 $ | 0 | 0 | 0 | — | — |');
  });

  it('48 h : précise la durée observée quand elle est plus courte, ou l\'absence de relevé', () => {
    expect(text(account())).toContain('48 dernières heures : aucun.');
    expect(text(account({ recentGaps: { ...account().recentGaps, spanMs: 12 * H } }))).toContain('48 dernières heures : aucun (12,0 h observées seulement).');
    expect(text(account({ recentGaps: equityGaps([]) }))).toContain('48 dernières heures : aucun relevé.');
    expect(text(account())).toContain('seule sa partie dans les 48 h entre dans le total');
  });

  it('dit sur quel compte porte l\'effet des agents', () => {
    expect(text(account(), '10 000 $')).toContain('Mesuré sur le compte 10 000 $ seulement.');
    expect(text(account())).not.toContain('Mesuré sur le compte');
  });
});
