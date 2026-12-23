import { describe, expect, it } from 'vitest';
import { emptyShortGaps, noteGap, SHORT_GAP_MIN_MS, SHORT_GAP_TOTAL_MS } from '../src/short-gaps';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);

describe('trous courts : noteGap', () => {
  it('ignore un intervalle normal (moins de 10 min) et un trou long (1 h ou plus, déjà signalé par l’alerte de reprise)', () => {
    let s = emptyShortGaps();
    for (const gap of [10_000, SHORT_GAP_MIN_MS - 1, HOUR, 5 * HOUR]) {
      const r = noteGap(s, T0, gap);
      expect(r.alert).toBeNull();
      s = r.state;
    }
    expect(s.gaps).toEqual([]);
  });

  it('alerte quand le cumul des trous courts atteint 1 h sur 24 h, avec le nombre et le plus long', () => {
    let s = emptyShortGaps();
    const gaps = [12, 15, 20]; // 47 min : pas encore
    let t = T0;
    for (const m of gaps) {
      t += 2 * HOUR;
      const r = noteGap(s, t, m * MIN);
      expect(r.alert).toBeNull();
      s = r.state;
    }
    const r = noteGap(s, t + HOUR, 13 * MIN); // 60 min
    expect(r.alert).toEqual({ count: 4, totalMs: 60 * MIN, longestMs: 20 * MIN });
  });

  it('les trous de plus de 24 h ne comptent plus', () => {
    let s = noteGap(emptyShortGaps(), T0, 40 * MIN).state;
    const r = noteGap(s, T0 + 25 * HOUR, 30 * MIN);
    expect(r.alert).toBeNull();
    expect(r.state.gaps).toHaveLength(1);
    s = r.state;
    expect(noteGap(s, T0 + 26 * HOUR, 30 * MIN).alert).not.toBeNull();
  });

  it('après une alerte, le cumul repart de zéro : pas de seconde alerte sur les mêmes trous', () => {
    let s = noteGap(emptyShortGaps(), T0, 35 * MIN).state;
    const first = noteGap(s, T0 + HOUR, 30 * MIN);
    expect(first.alert).not.toBeNull();
    s = first.state;
    expect(s.gaps).toEqual([]);
    expect(noteGap(s, T0 + 2 * HOUR, 15 * MIN).alert).toBeNull();
  });

  it('le seuil vaut 1 h', () => {
    expect(SHORT_GAP_TOTAL_MS).toBe(HOUR);
    expect(SHORT_GAP_MIN_MS).toBe(10 * MIN);
  });
});
