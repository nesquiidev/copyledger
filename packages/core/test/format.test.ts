import { describe, expect, it } from 'vitest';
import { dec1, dec2, formatMoney, formatPrice, formatPx, formatSignedMoney, formatSignedUsd, formatUsd, pct, shortAddr, signedPct } from '../src/format';

describe('format', () => {
  it('formate les montants USD', () => {
    expect(formatUsd(2_300_000)).toBe('2,3 M$');
    expect(formatUsd(50_000)).toBe('50 k$');
    expect(formatUsd(1_234)).toBe('1,2 k$');
    expect(formatUsd(950)).toBe('950 $');
    expect(formatUsd(-1_500)).toBe('-1,5 k$');
    expect(formatSignedUsd(1_500)).toBe('+1,5 k$');
    expect(formatSignedUsd(-20)).toBe('-20 $');
  });
  it('affichage du dashboard : virgule française pour les scores et les prix', () => {
    expect(dec2(0.7)).toBe('0,70');
    expect(formatPrice(28.7925)).toBe('28,7925');
    expect(formatPrice(98450)).toBe('98450');
  });
  it('formate prix, adresses et pourcentages', () => {
    expect(formatPx(98450)).toBe('98450');
    expect(formatPx(0.1234567)).toBe('0.123457');
    expect(shortAddr('0xabcdef0000000000000000000000000000f123')).toBe('0xabcd…f123');
    expect(pct(0.64)).toBe('64 %');
    expect(signedPct(0.38)).toBe('+38 %');
    expect(signedPct(-0.05)).toBe('-5 %');
    expect(dec1(2.1)).toBe('2,1');
  });

  it('formatMoney : deux décimales à la française', () => {
    expect(formatMoney(10312.484)).toBe('10\u202f312,48 $');
    expect(formatMoney(-0.5)).toBe('-0,50 $');
    expect(formatSignedMoney(84.2)).toBe('+84,20 $');
    expect(formatSignedMoney(-6.42)).toBe('-6,42 $');
  });
});
