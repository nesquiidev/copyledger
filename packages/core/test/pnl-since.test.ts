import { describe, expect, it } from 'vitest';
import { pnlSince } from '../src/hyperliquid/parse';

const h = [{ time: 0, value: 0 }, { time: 100, value: 50 }, { time: 200, value: -30 }];

describe('pnlSince', () => {
  it('gain entre `since` (interpolé) et le dernier point', () => {
    expect(pnlSince(h, 100)).toBe(-80);
    expect(pnlSince(h, 50)).toBe(-55);
  });
  it('avant le premier point : depuis ce point', () => {
    expect(pnlSince(h, -10)).toBe(-30);
  });
  it('inconnu sans historique, sans point récent ou avec une valeur illisible', () => {
    expect(pnlSince([], 0)).toBeNull();
    expect(pnlSince(h, 300)).toBeNull();
    expect(pnlSince([...h, { time: 300, value: NaN }], 0)).toBeNull();
  });
});
