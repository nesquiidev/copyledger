// packages/core/test/copy-watch.test.ts
import { describe, expect, it } from 'vitest';
import { copySchema } from '../src/config';
import {
  buildSettingsPrompt, buildValidatorPrompt, buildWalletPrompt, parisHour, parseSettingsWatch, parseValidator, parseWalletWatch,
  WATCH_SETTING_LABEL, formatWatchChange, formatWatchValue, positionChanges, positionsResult, watchCancellable, summarizeWatch, watchSaved, withinBounds, type WatchRecord, type WatchTraderView,
} from '../src/copy';

const bounds = copySchema.parse({}).watch.bounds;
const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);
const trader = (address: string, o: Partial<WatchTraderView> = {}): WatchTraderView => ({
  address, rank: 1, share: 0.5, accountValue: 900_000, dayStartValue: 1_000_000, exposure: 4_500_000, leverage: 5,
  roi30d: 0.12, positions: [{ coin: 'BTC', szi: 10 }], lastFillAt: null, ...o,
});
const rec = (o: Partial<WatchRecord> = {}): WatchRecord => ({
  time: 1000, kind: 'wallet', target: A, valueBefore: null, valueProposed: null, reason: 'levier 18×', verdict: 'valider',
  verdictReason: 'ok', failure: null, haikuMs: 5, opusMs: 7, mode: 'observation', status: 'observée', appliedAt: null,
  cancelledAt: null, positionsJson: null, result24h: null, measure: null, ...o,
});

describe('positionChanges', () => {
  it('décrit ce qui a changé depuis le dernier cycle', () => {
    const out = positionChanges({ BTC: 1, ETH: 2 }, [{ coin: 'BTC', szi: 3 }, { coin: 'SOL', szi: 5 }]);
    expect(out.some((s) => s.startsWith('renforce BTC'))).toBe(true);
    expect(out).toContain('ouvre SOL long');
    expect(out).toContain('ferme ETH');
  });
  it('ne dit rien au premier cycle ni sans changement notable', () => {
    expect(positionChanges(undefined, [{ coin: 'BTC', szi: 1 }])).toEqual([]);
    expect(positionChanges({ BTC: 1 }, [{ coin: 'BTC', szi: 1.1 }])).toEqual([]);
  });
});

describe('prompts', () => {
  it('le résumé des wallets donne l’adresse exacte, le jour, le levier et les changements', () => {
    const p = buildWalletPrompt([trader(A)], { [A]: { ETH: 1 } }, 10 * 60_000);
    expect(p).toContain(A);
    expect(p).toContain('-10,0 %'); // 900 k sur 1 M depuis le début du jour
    expect(p).toContain('levier 5,0×');
    expect(p).toContain('ouvre BTC long');
    expect(p).toContain('ferme ETH');
  });
  it('le prompt des réglages donne les valeurs, les bornes et le journal', () => {
    const p = buildSettingsPrompt({
      settings: { coinShare: 0.3, liquidityShare: 0.1, traderMaxDayDrop: 0.25, traderMaxLeverage: 15 },
      base: { coinShare: 0.3, liquidityShare: 0.1, traderMaxDayDrop: 0.25, traderMaxLeverage: 15 },
      bounds, balance: 'Bilan : +12 $', journal: ['10:00 BTC : cible plafonnée'],
    });
    expect(p).toContain('coinShare : 0,3 (bornes 0,2 à 0,4)');
    expect(p).toContain('Bilan : +12 $');
    expect(p).toContain('BTC : cible plafonnée');
  });
  it('le prompt de validation donne la proposition, les preuves et les propositions récentes', () => {
    const p = buildValidatorPrompt({
      proposal: 'Mettre 0xaaaa de côté : levier 18×', evidence: 'Traders copiés : …', current: 'levier maximal 15×',
      recent: ['refusée hier : bruit'],
    });
    expect(p).toContain('Mettre 0xaaaa de côté');
    expect(p).toContain('Traders copiés');
    expect(p).toContain('refusée hier : bruit');
  });
});

describe('parseWalletWatch', () => {
  const known = new Set([A, B]);
  it('ne garde que les mises de côté motivées sur des traders connus, sans doublon', () => {
    const out = parseWalletWatch({
      traders: [
        { adresse: A.toUpperCase().replace('0X', '0x'), action: 'mettre_de_côté', raison: ' levier 18× ' },
        { adresse: A, action: 'mettre_de_côté', raison: 'doublon' },
        { adresse: B, action: 'RAS', raison: 'rien' },
        { adresse: '0x' + 'c'.repeat(40), action: 'mettre_de_côté', raison: 'inconnu' },
        { adresse: B, action: 'mettre_de_côté', raison: '' },
      ],
    }, known);
    expect(out).toEqual([{ address: A, reason: 'levier 18×' }]);
  });
  it('rejette une réponse hors contrat', () => {
    expect(parseWalletWatch(null, known)).toBeNull();
    expect(parseWalletWatch({ traders: 'x' }, known)).toBeNull();
  });
});

describe('parseSettingsWatch', () => {
  it('lit « aucun », un changement valide, et rejette le reste', () => {
    expect(parseSettingsWatch({ aucun: true, raison: 'rien' })).toBe('aucun');
    expect(parseSettingsWatch({ aucun: false, reglage: 'coinShare', valeur: 0.25, raison: ' trop de concentration ' }))
      .toEqual({ setting: 'coinShare', value: 0.25, reason: 'trop de concentration' });
    expect(parseSettingsWatch({ aucun: false, reglage: 'maxLeverage', valeur: 3, raison: 'x' })).toBeNull();
    expect(parseSettingsWatch({ aucun: false, reglage: 'coinShare', valeur: 'x', raison: 'x' })).toBeNull();
    expect(parseSettingsWatch({ aucun: false, reglage: 'coinShare', valeur: 0.25, raison: '' })).toBeNull();
  });
});

describe('parseValidator', () => {
  it('lit un verdict motivé, rejette le reste', () => {
    expect(parseValidator({ verdict: 'valider', raison: ' chiffres solides ' })).toEqual({ verdict: 'valider', reason: 'chiffres solides' });
    expect(parseValidator({ verdict: 'refuser', raison: 'trop tôt' })).toEqual({ verdict: 'refuser', reason: 'trop tôt' });
    expect(parseValidator({ verdict: 'peut-être', raison: 'x' })).toBeNull();
    expect(parseValidator({ verdict: 'valider', raison: '' })).toBeNull();
  });
});

describe('bornes et mesure', () => {
  it('withinBounds est inclusif et refuse NaN', () => {
    expect(withinBounds('coinShare', 0.2, bounds)).toBe(true);
    expect(withinBounds('coinShare', 0.4, bounds)).toBe(true);
    expect(withinBounds('coinShare', 0.41, bounds)).toBe(false);
    expect(withinBounds('traderMaxLeverage', 7.9, bounds)).toBe(false);
    expect(withinBounds('coinShare', Number.NaN, bounds)).toBe(false);
  });
  it('positionsResult : somme des gains au prix donné, null si un prix manque', () => {
    const ps = [{ coin: 'BTC', sz: 0.1, refPx: 50_000 }, { coin: 'ETH', sz: -1, refPx: 2_000 }];
    expect(positionsResult(ps, { BTC: 49_000, ETH: 2_100 })).toBeCloseTo(0.1 * -1000 + -1 * 100);
    expect(positionsResult(ps, { BTC: 49_000 })).toBeNull();
  });
  it('watchSaved : une perte évitée est positive, seulement si mesuré et validé', () => {
    expect(watchSaved(rec({ measure: 'ok', result24h: -100 }))).toBe(100);
    expect(watchSaved(rec({ measure: 'ok', result24h: 40 }))).toBe(-40);
    expect(watchSaved(rec({ measure: 'non mesurable' }))).toBeNull();
    expect(watchSaved(rec({ kind: 'reglage', measure: 'ok', result24h: -100 }))).toBeNull();
    expect(watchSaved(rec({ verdict: 'refuser', measure: 'ok', result24h: -100 }))).toBeNull();
  });
});

describe('summarizeWatch', () => {
  it('compte verdicts, statuts, échecs et bilan à 24 h', () => {
    const now = 100_000_000;
    const s = summarizeWatch([
      rec({ time: now - 1000, status: 'appliquée', measure: 'ok', result24h: -100 }),
      rec({ time: now - 2000, status: 'observée', measure: 'ok', result24h: 30 }),
      rec({ time: now - 3000, status: 'refusée', verdict: 'refuser' }),
      rec({ time: now - 4000, status: 'refusée', verdict: null, failure: 'délai de 60 s dépassé' }),
      rec({ time: now - 90_000_000, status: 'annulée' }),
    ], now);
    expect(s.count).toBe(5);
    expect(s.count24h).toBe(4);
    expect(s.failures24h).toBe(1);
    expect(s.byVerdict).toEqual({ valider: 3, refuser: 1, aucun: 1 });
    expect(s.byStatus).toMatchObject({ appliquée: 1, observée: 1, refusée: 2, annulée: 1 });
    expect(s.h24).toEqual({ avoided: 100, missed: 30, net: 70, n: 2 });
  });
});

describe('parisHour', () => {
  it('donne l’heure de Paris (hiver : UTC+1)', () => {
    expect(parisHour(Date.UTC(2026, 11, 16, 0, 30))).toBe(1);
    expect(parisHour(Date.UTC(2026, 11, 16, 9, 0))).toBe(10);
    expect(parisHour(Date.UTC(2026, 11, 16, 23, 30))).toBe(0);
  });
});

describe('texte visible des réglages', () => {
  it('libellés en français des quatre réglages', () => {
    expect(WATCH_SETTING_LABEL).toEqual({
      coinShare: 'part max par crypto', liquidityShare: 'part max du carnet',
      traderMaxDayDrop: 'perte du jour max d\'un trader', traderMaxLeverage: 'levier max d\'un trader',
    });
  });

  it('formatWatchValue : pourcentages à virgule (une décimale au plus), levier en ×', () => {
    expect(formatWatchValue('coinShare', 0.3)).toBe('30 %');
    expect(formatWatchValue('coinShare', 0.275)).toBe('27,5 %');
    expect(formatWatchValue('liquidityShare', 0.05)).toBe('5 %');
    expect(formatWatchValue('traderMaxDayDrop', 0.1234)).toBe('12,3 %');
    expect(formatWatchValue('traderMaxLeverage', 15)).toBe('15×');
    expect(formatWatchValue('traderMaxLeverage', 12.5)).toBe('12,5×');
  });

  it('formatWatchChange : avant → après, « — » à la place d\'une valeur absente', () => {
    expect(formatWatchChange('coinShare', 0.3, 0.25)).toBe('part max par crypto : 30 % → 25 %');
    expect(formatWatchChange('traderMaxLeverage', 15, 11)).toBe('levier max d\'un trader : 15× → 11×');
    expect(formatWatchChange('coinShare', null, 0.25)).toBe('part max par crypto : — → 25 %');
    expect(formatWatchChange('coinShare', 0.3, null)).toBe('part max par crypto : 30 % → —');
  });
});

describe('watchCancellable', () => {
  const day = (h: number) => Date.UTC(2026, 11, 16, h, 0, 0); // 16/12, heure UTC (Paris = UTC+1)
  const row = (o: Partial<WatchRecord> = {}) => ({ id: 7, ...rec({ status: 'appliquée', ...o }) });
  it('mise de côté : annulable le jour où elle a été appliquée, pas le lendemain', () => {
    expect(watchCancellable(row({ time: day(10), appliedAt: day(10) }), new Set(), day(12))).toBe(true);
    expect(watchCancellable(row({ time: day(10), appliedAt: day(10) }), new Set(), day(24) + 1)).toBe(false);
  });
  it('mise de côté proposée la veille au soir mais appliquée après minuit (Paris) : jugée sur l\'application', () => {
    const time = Date.UTC(2026, 11, 15, 22, 50, 0); // 23 h 50 à Paris le 15
    const appliedAt = Date.UTC(2026, 11, 15, 23, 10, 0); // 0 h 10 à Paris le 16
    expect(watchCancellable(row({ time, appliedAt }), new Set(), day(12))).toBe(true);
    expect(watchCancellable(row({ time, appliedAt }), new Set(), Date.UTC(2026, 11, 15, 22, 55, 0))).toBe(false); // pas encore appliquée
  });
  it('réglage : annulable tant que sa surcharge est en vigueur ; rien si le statut n\'est pas « appliquée »', () => {
    expect(watchCancellable(row({ kind: 'reglage', target: 'coinShare', appliedAt: day(10) }), new Set([7]), day(12))).toBe(true);
    expect(watchCancellable(row({ kind: 'reglage', target: 'coinShare', appliedAt: day(10) }), new Set(), day(12))).toBe(false);
    expect(watchCancellable(row({ status: 'annulée', appliedAt: day(10) }), new Set(), day(12))).toBe(false);
  });
});
