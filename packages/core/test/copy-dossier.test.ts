import { describe, expect, it } from 'vitest';
import { accountPerformance, dailyStopOverrun, equityGaps, formatDossier, type DossierAccount } from '../src/copy';

const MIN = 60_000;
const DAY = 86_400_000;
const eq = (time: number, equity: number) => ({ time, equity });

describe('dossier : equityGaps (trous de service vus dans l\'équité)', () => {
  it('ne compte rien quand les relevés se suivent à moins de 10 min', () => {
    const g = equityGaps([eq(0, 1), eq(MIN, 1), eq(5 * MIN, 1), eq(14 * MIN, 1)]);
    expect(g).toEqual({ short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 14 * MIN, openMs: 0, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('distingue les trous courts (10 min à 1 h) des longs (1 h et plus)', () => {
    const g = equityGaps([eq(0, 1), eq(20 * MIN, 1), eq(20 * MIN + 2 * MIN, 1), eq(22 * MIN + 3 * 60 * MIN, 1)]);
    expect(g.short).toBe(1); // 20 min
    expect(g.long).toBe(1); // 3 h
    expect(g.totalMs).toBe(20 * MIN + 180 * MIN);
    expect(g.longestMs).toBe(180 * MIN);
  });

  it('un trou d\'exactement 10 min compte, un de 1 h est long', () => {
    expect(equityGaps([eq(0, 1), eq(10 * MIN, 1)]).short).toBe(1);
    expect(equityGaps([eq(0, 1), eq(60 * MIN, 1)])).toMatchObject({ short: 0, long: 1 });
  });

  it('gère une série vide ou d\'un seul point', () => {
    const none = { short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 0, openMs: 0, moveUsd: 0, worstMoveUsd: 0 };
    expect(equityGaps([])).toEqual(none);
    expect(equityGaps([], { since: 0, until: 180 * MIN })).toEqual(none);
    expect(equityGaps([eq(0, 1)])).toEqual(none);
  });

  it('un trou à cheval sur `since` est classé sur sa durée entière et limité à la fenêtre', () => {
    const g = equityGaps([eq(0, 1), eq(90 * MIN, 1), eq(95 * MIN, 1)], { since: 80 * MIN });
    expect(g).toEqual({ short: 0, long: 1, totalMs: 10 * MIN, longestMs: 10 * MIN, spanMs: 15 * MIN, openMs: 0, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('ignore un trou fini avant `since`', () => {
    const g = equityGaps([eq(0, 1), eq(30 * MIN, 1), eq(35 * MIN, 1)], { since: 31 * MIN });
    expect(g).toEqual({ short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 4 * MIN, openMs: 0, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('compte le trou en cours jusqu\'à `until`, à partir de 10 min', () => {
    const series = [eq(0, 1), eq(5 * MIN, 1)];
    expect(equityGaps(series, { until: 35 * MIN })).toEqual({ short: 1, long: 0, totalMs: 30 * MIN, longestMs: 30 * MIN, spanMs: 35 * MIN, openMs: 30 * MIN, moveUsd: 0, worstMoveUsd: 0 });
    expect(equityGaps(series, { until: 14 * MIN })).toEqual({ short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 14 * MIN, openMs: 0, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('aucun relevé après `since` : le trou en cours est compté et limité à la fenêtre', () => {
    const g = equityGaps([eq(0, 1), eq(5 * MIN, 1)], { since: 100 * MIN, until: 220 * MIN });
    expect(g).toEqual({ short: 0, long: 1, totalMs: 120 * MIN, longestMs: 120 * MIN, spanMs: 120 * MIN, openMs: 215 * MIN, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('somme la variation d\'équité des trous et retient la plus forte perte, hors des intervalles sans trou', () => {
    // +50 pendant le premier trou, −200 pendant le second ; les −500 entre les deux ne sont pas un trou.
    const g = equityGaps([eq(0, 1_000), eq(20 * MIN, 1_050), eq(25 * MIN, 550), eq(100 * MIN, 350)]);
    expect(g).toMatchObject({ short: 1, long: 1, moveUsd: -150, worstMoveUsd: -200 });
  });

  it('sans trou perdant, la plus forte perte reste à 0', () => {
    expect(equityGaps([eq(0, 100), eq(20 * MIN, 130)])).toMatchObject({ moveUsd: 30, worstMoveUsd: 0 });
  });

  it('le trou en cours n\'entre pas dans la variation d\'équité', () => {
    const g = equityGaps([eq(0, 1_000), eq(20 * MIN, 900)], { until: 200 * MIN });
    expect(g).toMatchObject({ short: 1, long: 1, openMs: 180 * MIN, moveUsd: -100, worstMoveUsd: -100 });
  });

  it('un trou à cheval sur `since` est compté mais pas sa variation d\'équité', () => {
    const series = [eq(0, 1_000), eq(90 * MIN, 400), eq(110 * MIN, 420)];
    expect(equityGaps(series, { since: 80 * MIN })).toMatchObject({ short: 1, long: 1, totalMs: 30 * MIN, moveUsd: 20, worstMoveUsd: 0 });
  });

  it('sans équité dans la série, la variation reste à 0', () => {
    expect(equityGaps([{ time: 0 }, { time: 90 * MIN }])).toMatchObject({ long: 1, moveUsd: 0, worstMoveUsd: 0 });
  });

  it('compte plus jeune que la fenêtre : la durée observée part du premier relevé', () => {
    const g = equityGaps([eq(1_000 * MIN, 1), eq(1_001 * MIN, 1)], { since: 0, until: 1_002 * MIN });
    expect(g.spanMs).toBe(2 * MIN);
  });
});

describe('dossier : accountPerformance', () => {
  const base = { startingCapital: 10_000, orders: [], funding: 0 };

  it('donne le rendement, le plus haut et la pire baisse depuis un sommet', () => {
    const p = accountPerformance({ ...base, equity: [eq(0, 10_000), eq(DAY, 11_000), eq(2 * DAY, 8_800), eq(3 * DAY, 9_500)] });
    expect(p.finalEquity).toBe(9_500);
    expect(p.returnPct).toBeCloseTo(-5, 6);
    expect(p.peakEquity).toBe(11_000);
    expect(p.maxDrawdownPct).toBeCloseTo(20, 6); // 11 000 → 8 800
    expect(p.days).toBeCloseTo(3, 6);
  });

  it('la baisse maximale part du capital de départ tant que l\'équité ne l\'a pas dépassé', () => {
    const p = accountPerformance({ ...base, equity: [eq(0, 10_000), eq(DAY, 9_000), eq(2 * DAY, 9_500)] });
    expect(p.maxDrawdownPct).toBeCloseTo(10, 6);
    expect(p.peakEquity).toBe(10_000);
  });

  it('somme les frais, le volume, les ordres et le funding', () => {
    const p = accountPerformance({
      startingCapital: 100, equity: [eq(0, 100), eq(DAY, 100)], funding: -1.5,
      orders: [{ sz: -2, avgPx: 50, fee: 0.04, slippage: 0.1 }, { sz: 1, avgPx: 10, fee: 0.01, slippage: 0.02 }],
    });
    expect(p.orders).toBe(2);
    expect(p.volume).toBeCloseTo(110, 6);
    expect(p.fees).toBeCloseTo(0.05, 9);
    expect(p.slippage).toBeCloseTo(0.12, 9);
    expect(p.funding).toBe(-1.5);
  });

  it('sans relevé : tout à zéro, rendement nul', () => {
    const p = accountPerformance({ ...base, equity: [] });
    expect(p).toMatchObject({ finalEquity: 10_000, returnPct: 0, maxDrawdownPct: 0, days: 0, orders: 0 });
  });
});

describe('dossier : dailyStopOverrun', () => {
  const at = (day: number, hour: number, min = 0) => Date.UTC(2026, 11, day, hour, min);

  it('change de jour à minuit de Paris, pas à minuit UTC', () => {
    // 23:30 UTC le 10 = 00:30 le 11 à Paris : la référence du 11 est 9 000, la baisse depuis 10 000 n'est d'aucun jour.
    const r = dailyStopOverrun([eq(at(10, 12), 10_000), eq(at(10, 23, 30), 9_000), eq(at(11, 12), 8_900)], 0.05);
    expect(r).toMatchObject({ days: 2, hit: 0 });
    expect(r.worstLow?.day).toBe(Date.UTC(2026, 11, 11));
    expect(r.worstLow?.pct).toBeCloseTo(-100 / 90, 6);
  });

  it('retient un creux au-delà du seuil même si la journée remonte ensuite', () => {
    const r = dailyStopOverrun([eq(at(10, 8), 100), eq(at(10, 12), 88), eq(at(10, 18), 97)], 0.05);
    expect(r).toMatchObject({ days: 1, hit: 1 });
    expect(r.worstLow?.pct).toBeCloseTo(-12, 6);
    expect(r.worstClose?.pct).toBeCloseTo(-3, 6);
  });

  it('le pire creux et la pire fin peuvent être de jours différents', () => {
    const r = dailyStopOverrun([
      eq(at(10, 8), 100), eq(at(10, 12), 80), eq(at(10, 18), 99),
      eq(at(11, 8), 100), eq(at(11, 12), 90), eq(at(11, 18), 91),
    ], 0.05);
    expect(r).toMatchObject({ days: 2, hit: 2 });
    expect(r.worstLow?.day).toBe(Date.UTC(2026, 11, 10));
    expect(r.worstLow?.pct).toBeCloseTo(-20, 6);
    expect(r.worstClose?.day).toBe(Date.UTC(2026, 11, 11));
    expect(r.worstClose?.pct).toBeCloseTo(-9, 6);
  });

  it('sans dépassement : pas de pire fin', () => {
    const r = dailyStopOverrun([eq(at(10, 8), 100), eq(at(10, 12), 96)], 0.05);
    expect(r).toMatchObject({ days: 1, hit: 0, worstClose: null });
    expect(r.worstLow?.pct).toBeCloseTo(-4, 6);
  });

  it('compte le seuil exactement atteint', () => {
    expect(dailyStopOverrun([eq(at(10, 8), 10_000), eq(at(10, 12), 9_500)], 0.05).hit).toBe(1);
  });

  it('série vide ou référence nulle : aucun jour', () => {
    const none = { stopPct: 0.05, days: 0, hit: 0, worstLow: null, worstClose: null };
    expect(dailyStopOverrun([], 0.05)).toEqual(none);
    expect(dailyStopOverrun([eq(at(10, 8), 0)], 0.05)).toEqual(none);
  });
});

describe('dossier : formatDossier', () => {
  const account = (o: Partial<DossierAccount> = {}): DossierAccount => ({
    label: '10 000 $', startingCapital: 10_000,
    performance: { finalEquity: 7_383.1, returnPct: -26.17, peakEquity: 10_050, maxDrawdownPct: 27.5, days: 6.4, orders: 3463, volume: 467_933, fees: 210.57, slippage: 51.2, funding: -12.3 },
    gaps: { short: 3, long: 1, totalMs: 4 * 3_600_000, longestMs: 3 * 3_600_000, spanMs: 40 * 3_600_000, openMs: 0, moveUsd: -812.4, worstMoveUsd: -300 },
    recentGaps: { short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 48 * 3_600_000, openMs: 0, moveUsd: 0, worstMoveUsd: 0 },
    daily: { days: 0, wins: 0, losses: 0, worst: null, best: null },
    stops: 4, exposure: 4.27, ...o,
  });
  const input = {
    generatedAt: Date.UTC(2026, 11, 20, 19, 0), decisionDate: '2027-01-16',
    accounts: [account(), account({ label: '100 $', startingCapital: 100 })],
    placebo: '## Compte 10 000 $\n\nVerdict : trop peu de vetos', validation: '## Horizon 7 jours\n\n0 trader mesuré',
    agents: { superviseur: { net: 873, n: 16 }, veille: { net: 1_847, n: 4 } },
  };

  it('contient le titre, la date de décision, et un tableau des comptes', () => {
    const t = formatDossier(input);
    expect(t).toContain('# Dossier de décision');
    expect(t).toContain('2027-01-16');
    expect(t).toContain('| 10 000 $ |');
    expect(t).toContain('| 100 $ |');
    expect(t).toMatch(/−26,2 ?%|-26,2 ?%/);
  });

  it('reprend les frais, la pire baisse et les trous de service', () => {
    const t = formatDossier(input);
    expect(t).toContain('210,57');
    expect(t).toMatch(/27,5 ?%/);
    expect(t).toMatch(/3 courts?/);
    expect(t).toMatch(/1 long/);
  });

  it('donne les trous des 48 dernières heures à part, pour voir si le service est stable maintenant', () => {
    const t = formatDossier({
      ...input,
      accounts: [account({ recentGaps: { short: 2, long: 0, totalMs: 72 * MIN, longestMs: 50 * MIN, spanMs: 48 * 60 * MIN, openMs: 0, moveUsd: 0, worstMoveUsd: 0 } }), account({ label: '100 $' })],
    });
    expect(t).toMatch(/48 dernières heures : 2 courts, 0 long/);
    expect(t).toContain('2 courts, 0 long, 1,2 h au total (2,5 % du temps observé).');
    expect(t).toMatch(/48 dernières heures : aucun/);
  });

  it('rapporte le total des trous au temps observé et annonce les coupures ignorées', () => {
    const t = formatDossier(input);
    expect(t).toContain('4,0 h au total (10,0 % du temps observé)');
    expect(t).toContain('Les coupures de moins de 10 min ne sont pas comptées.');
    expect(t).not.toContain('Trou en cours');
  });

  it('signale un trou en cours et depuis combien de temps', () => {
    const t = formatDossier({ ...input, accounts: [account({ gaps: { ...account().gaps, openMs: 180 * MIN } })] });
    expect(t).toContain('Trou en cours : aucun relevé depuis 3,0 h.');
  });

  it('chiffre ce qui s\'est joué pendant les trous terminés, à côté du résultat total', () => {
    const t = formatDossier({ ...input, accounts: [account()] });
    expect(t).toContain('Variation de l\'équité pendant les trous terminés : −812,40 $ (résultat total depuis le départ : −2 616,90 $) ; plus forte perte sur un seul trou : −300,00 $.');
    expect(t).toContain('pas l\'écart avec ce que la copie aurait fait sans le trou');
  });

  it('pas de perte maximale quand aucun trou n\'a perdu', () => {
    const t = formatDossier({ ...input, accounts: [account({ gaps: { ...account().gaps, moveUsd: 12, worstMoveUsd: 0 } })] });
    expect(t).toContain('pendant les trous terminés : +12,00 $ (résultat total depuis le départ : −2 616,90 $).');
    expect(t).not.toContain('plus forte perte sur un seul trou');
  });

  it('pas de variation quand le seul trou est celui en cours', () => {
    const gaps = equityGaps([eq(0, 100), eq(MIN, 100)], { until: 181 * MIN });
    const t = formatDossier({ ...input, accounts: [account({ gaps })] });
    expect(t).toContain('Trou en cours');
    expect(t).not.toContain('Variation de l\'équité pendant les trous terminés');
  });

  it('pas de pourcentage sans durée observée', () => {
    const empty = equityGaps([]);
    const t = formatDossier({ ...input, accounts: [account({ gaps: empty, recentGaps: empty })] });
    expect(t).toContain('0 min au total, le plus long');
    expect(t).not.toContain('du temps observé');
    expect(t).not.toMatch(/NaN|Infinity/);
  });

  it('insère l\'effet des agents, le placebo et la validation du score en abaissant leurs titres', () => {
    const t = formatDossier(input);
    expect(t).toContain('+873');
    expect(t).toContain('+1 847');
    expect(t).toContain('### Compte 10 000 $');
    expect(t).toContain('Verdict : trop peu de vetos');
    expect(t).toContain('### Horizon 7 jours');
    expect(t).not.toMatch(/^## Compte 10 000 \$/m);
  });

  it('chiffre le dépassement du stop journalier, et pas de section sans le champ', () => {
    const result = { stopPct: 0.05, days: 9, hit: 3, worstLow: { day: Date.UTC(2026, 11, 15), pct: -12.34 }, worstClose: null };
    const t = formatDossier({ ...input, stopOverrun: [{ label: '100 $', result }] });
    expect(t).toContain('## Stop journalier : jusqu\'où la perte est allée');
    expect(t).toContain('| 100 $ | −5 % | 9 | 3 | −12,3 % (15/12) | — |');
    expect(formatDossier(input)).not.toContain('## Stop journalier');
    expect(formatDossier({ ...input, stopOverrun: [] })).not.toContain('## Stop journalier');
  });

  it('dit quel compte n\'a pas de mesure du stop, sans perdre les autres', () => {
    const result = { stopPct: 0.05, days: 2, hit: 0, worstLow: null, worstClose: null };
    const t = formatDossier({ ...input, stopOverrun: [{ label: '10 000 $', result: null }, { label: '100 $', result }] });
    expect(t).toContain('10 000 $ : mesure indisponible.');
    expect(t).toContain('| 100 $ | −5 % | 2 | 0 | — | — |');
    expect(t).toContain('Jours au seuil ou au-delà |');
  });

  it('signale ce qui ne permet pas de conclure (peu de jours, pas de trader mesuré)', () => {
    const t = formatDossier({ ...input, scoreConclusive: false, placeboConclusive: false });
    expect(t).toMatch(/Ce qui manque/);
    expect(t).toMatch(/placebo/i);
    expect(t).toMatch(/score/i);
  });

  it('pas de rubrique « ce qui manque » quand tout est mesuré', () => {
    const t = formatDossier({
      ...input, scoreConclusive: true, placeboConclusive: true,
      accounts: [account({ performance: { ...account().performance, days: 30 } })],
    });
    expect(t).not.toMatch(/Ce qui manque/);
  });
});
