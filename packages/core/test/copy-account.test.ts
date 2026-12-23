import { describe, expect, it } from 'vitest';
import { CopyAccount, initialCopyState, parisDay } from '../src/copy/account';

const markets = { BTC: { szDecimals: 5, maxLeverage: 10 }, ETH: { szDecimals: 4, maxLeverage: 20 } };
const acct = () => new CopyAccount(initialCopyState(10_000));

describe('CopyAccount', () => {
  it('ouvre puis renforce : prix d’entrée moyen, frais déduits du solde', () => {
    const a = acct();
    expect(a.applyFill('BTC', 1, 100, 1, 0)).toBe(0);
    a.applyFill('BTC', 1, 110, 1, 5);
    expect(a.position('BTC')).toMatchObject({ szi: 2, entryPx: 105, openedAt: 0 });
    expect(a.state().balance).toBe(9998);
  });

  it('réduit puis ferme : P&L réalisé au solde', () => {
    const a = acct();
    a.applyFill('BTC', 2, 100, 0, 0);
    expect(a.applyFill('BTC', -1, 110, 0, 1)).toBe(10);
    expect(a.position('BTC')!.szi).toBe(1);
    expect(a.applyFill('BTC', -1, 90, 0, 2)).toBe(-10);
    expect(a.position('BTC')).toBeUndefined();
    expect(a.state().balance).toBe(10_000);
  });

  it('inverse un short en long : réalise le short, rouvre au prix d’exécution', () => {
    const a = acct();
    a.applyFill('ETH', -1, 200, 0, 0);
    a.applyFill('ETH', 3, 180, 0, 7);
    expect(a.position('ETH')).toMatchObject({ szi: 2, entryPx: 180, openedAt: 7, funding: 0 });
    expect(a.state().balance).toBe(10_020);
  });

  it('funding : un long paie un taux positif, un short le reçoit', () => {
    const a = acct();
    a.applyFill('BTC', 1, 100, 0, 0);
    a.applyFill('ETH', -1, 200, 0, 0);
    a.applyFunding('BTC', -0.5);
    a.applyFunding('ETH', 0.25);
    expect(a.state().balance).toBe(9999.75);
    expect(a.position('BTC')!.funding).toBe(-0.5);
  });

  it('valorisation : équité, exposition, marge et maintien', () => {
    const a = acct();
    a.applyFill('BTC', 1, 100, 0, 0);
    a.applyFill('ETH', -2, 50, 0, 0);
    const v = a.valuation({ BTC: 110, ETH: 40 }, markets);
    expect(v.unrealized).toBe(30);
    expect(v.equity).toBe(10_030);
    expect(v.long).toBe(110);
    expect(v.short).toBe(80);
    expect(v.margin).toBeCloseTo(110 / 10 + 80 / 20);
    expect(v.maintenance).toBeCloseTo(v.margin / 2);
  });

  it('sans prix pour une crypto, la valorise au prix d’entrée', () => {
    const a = acct();
    a.applyFill('BTC', 1, 100, 0, 0);
    expect(a.valuation({}, markets).equity).toBe(10_000);
  });

  it('prix de liquidation estimé d’un long et d’un short (marge cross)', () => {
    const long = new CopyAccount(initialCopyState(10));
    long.applyFill('BTC', 1, 100, 0, 0);
    expect(long.liquidationPx('BTC', { BTC: 100 }, markets)).toBeCloseTo(90 / 0.95);
    const short = new CopyAccount(initialCopyState(10));
    short.applyFill('BTC', -1, 100, 0, 0);
    expect(short.liquidationPx('BTC', { BTC: 100 }, markets)).toBeCloseTo(110 / 1.05);
  });

  it('bascule de jour à Paris : clôt la veille', () => {
    const a = acct();
    const t1 = Date.UTC(2026, 11, 13, 22, 30); // 23 h 30 à Paris
    const t2 = Date.UTC(2026, 11, 13, 23, 30); // 0 h 30 le 14 à Paris
    expect(parisDay(t1)).toBe('2026-12-13');
    expect(a.rollDay(10_000, t1)).toBe(true);
    expect(a.rollDay(10_050, t1 + 60_000)).toBe(false);
    expect(a.rollDay(10_100, t2)).toBe(true);
    expect(a.state().previousDay).toEqual({ day: '2026-12-13', startEquity: 10_000, endEquity: 10_100 });
    expect(a.state().today).toEqual({ day: '2026-12-14', startEquity: 10_100 });
  });
});
