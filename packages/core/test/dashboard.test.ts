import { describe, expect, it } from 'vitest';
import type { LivePosition, LiveSnapshot } from '../src/copy/types';
import {
  copiedAddresses, demoSummary, eventLabel, formatAgo, formatRoi, groupPositions, rejectionLabel, splitContributors, traderCopyShare,
} from '../src/dashboard';

const live = (over: Partial<LiveSnapshot> = {}): LiveSnapshot => ({
  equity: 110, balance: 100, unrealized: 10, exposure: 330, long: 30, short: 300, margin: 40, maintenance: 20,
  time: 1, marginLevel: 275, capFactor: 1, stopped: false, positions: [], traders: [], ...over,
});
const NOW = Date.UTC(2026, 11, 17, 10, 0, 0); // 17/12/2026 à Paris

describe('demoSummary', () => {
  it('équité, écart au capital, gain du jour et exposition', () => {
    const s = demoSummary(live(), { day: '2026-12-17', startEquity: 104 }, 100, NOW);
    expect(s.equity).toBe(110);
    expect(s.sinceStart).toBeCloseTo(10);
    expect(s.sinceStartPct).toBeCloseTo(0.1);
    expect(s.dayPnl).toBeCloseTo(6);
    expect(s.exposureX).toBeCloseTo(3);
  });
  it('journée périmée ou absente : pas de gain du jour ; capital nul ou équité nulle : null', () => {
    expect(demoSummary(live(), { day: '2026-12-16', startEquity: 104 }, 100, NOW).dayPnl).toBeNull();
    expect(demoSummary(live(), null, 100, NOW).dayPnl).toBeNull();
    expect(demoSummary(live(), null, 0, NOW).sinceStartPct).toBeNull();
    expect(demoSummary(live({ equity: 0 }), null, 100, NOW).exposureX).toBeNull();
  });
});

describe('traderCopyShare / copiedAddresses', () => {
  const pos = (coin: string, value: number, shares: [string, number][]) => ({
    coin, szi: -1, entryPx: 1, openedAt: 0, funding: 0, markPx: 1, value, unrealizedPnl: 0, liquidationPx: null,
    contributors: shares.map(([address, share], i) => ({ address, rank: i + 1, share })),
  }) as LivePosition;
  const l = live({
    traders: [
      { address: '0xa', rank: 1, accountValue: 1e6, exposure: 150, sidelined: null },
      { address: '0xb', rank: 2, accountValue: 1e6, exposure: 50, sidelined: 'levier 18×' },
    ],
    positions: [pos('BTC', 200, [['0xa', 0.75], ['0xb', 0.25]]), pos('ETH', 100, [['0xa', 1]])],
  });

  it('part d\'un trader : exposition, crypto triées par valeur, mise de côté', () => {
    const a = traderCopyShare(l, '0xa')!;
    expect(a).toMatchObject({ rank: 1, exposure: 150, sidelined: null });
    expect(a.coins).toEqual([{ coin: 'BTC', share: 0.75, value: 150 }, { coin: 'ETH', share: 1, value: 100 }]);
    expect(traderCopyShare(l, '0xb')).toMatchObject({ sidelined: 'levier 18×', coins: [{ coin: 'BTC', share: 0.25, value: 50 }] });
  });
  it('trader absent de la copie ou compte sans photo : null', () => {
    expect(traderCopyShare(l, '0xz')).toBeNull();
    expect(traderCopyShare(null, '0xa')).toBeNull();
  });
  it('copiedAddresses : les traders copiés, sans ceux mis de côté', () => {
    expect([...copiedAddresses(l)]).toEqual(['0xa']);
    expect(copiedAddresses(null).size).toBe(0);
  });
});

describe('groupPositions', () => {
  const p = (coin: string, value: number, unrealizedPnl = 0, funding = 0) => ({ coin, value, unrealizedPnl, funding }) as LivePosition;

  it('sépare les positions sous 1 % de l\'exposition et additionne ce qu\'elles cachent', () => {
    const g = groupPositions([p('C', 5, -2, 0.5), p('A', 900, 10), p('D', 4, 1, -0.2), p('B', 91, 3)]);
    expect(g.main.map((x) => x.coin)).toEqual(['A', 'B']);
    expect(g.small.map((x) => x.coin)).toEqual(['C', 'D']);
    expect(g.smallTotal.value).toBeCloseTo(9);
    expect(g.smallTotal.unrealizedPnl).toBeCloseTo(-1);
    expect(g.smallTotal.funding).toBeCloseTo(0.3);
  });

  it('ne regroupe pas une petite position seule', () => {
    const g = groupPositions([p('A', 999), p('B', 1)]);
    expect(g.main.map((x) => x.coin)).toEqual(['A', 'B']);
    expect(g.small).toEqual([]);
  });

  it('sans position : rien', () => {
    expect(groupPositions([]).main).toEqual([]);
    expect(groupPositions([]).small).toEqual([]);
  });
});

describe('splitContributors', () => {
  const c = (address: string, share: number) => ({ address, rank: 1, share });

  it('garde les trois premiers, met les autres de côté et compte ceux qui s\'affichent à 0 %', () => {
    const r = splitContributors([c('d', 0.1), c('a', 0.5), c('b', 0.25), c('c', 0.146), c('e', 0.004)]);
    expect(r.top.map((x) => x.address)).toEqual(['a', 'b', 'c']);
    expect(r.others.map((x) => x.address)).toEqual(['d']);
    expect(r.negligible).toBe(1);
  });

  it('trois traders ou moins : rien à déplier', () => {
    const r = splitContributors([c('a', 0.6), c('b', 0.4)]);
    expect(r).toEqual({ top: [c('a', 0.6), c('b', 0.4)], others: [], negligible: 0 });
  });
});

describe('eventLabel', () => {
  it('nomme les types d\'événements en français', () => {
    expect(eventLabel('OPEN')).toBe('ouverture');
    expect(eventLabel('INCREASE')).toBe('renfort');
    expect(eventLabel('DECREASE')).toBe('allègement');
    expect(eventLabel('FLIP')).toBe('retournement');
  });
});

describe('formatages', () => {
  it('rejectionLabel : libellé connu, motif inconnu rendu tel quel', () => {
    expect(rejectionLabel('minTradeCount')).toBe('trop peu de trades');
    expect(rejectionLabel('maxDrawdownLimit')).toBe('drawdown trop élevé');
    expect(rejectionLabel('maxDrawdownWhenPerfect')).toBe('réussite parfaite suspecte (drawdown élevé)');
    expect(rejectionLabel('autre')).toBe('autre');
  });
  it('formatAgo', () => {
    expect(formatAgo(NOW, null)).toBe('jamais');
    expect(formatAgo(NOW, NOW - 5_000)).toBe('5 s');
    expect(formatAgo(NOW, NOW - 120_000)).toBe('2 min');
    expect(formatAgo(NOW, NOW - 3 * 3_600_000)).toBe('3 h');
    expect(formatAgo(NOW, NOW - 3 * 86_400_000)).toBe('3 j');
  });
  it('formatRoi : une décimale, signe, virgule', () => {
    expect(formatRoi(0.032)).toBe('+3,2 %');
    expect(formatRoi(-0.1)).toBe('-10,0 %');
    expect(formatRoi(null)).toBe('—');
  });
});
