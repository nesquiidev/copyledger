// packages/core/src/copy/replay.ts
// Rejeu approximatif d'un compte de copie avec des plafonds d'exposition, à partir de l'historique de ses ordres et de prix publics.
// Approximations assumées : positions du pas précédent valorisées sur la variation de prix du pas, rééquilibrage continu à chaque
// pas (frais sur le volume échangé, sans bande ni minimum d'ordre), stop journalier et funding ignorés, tailles des traders non
// réajustées à l'équité contrefactuelle.

export interface ReplayOrder { time: number; coin: string; sz: number }

export interface ReplayInput {
  grid: number[]; // instants des pas, croissants
  orders: ReplayOrder[]; // triés par heure
  prices: Record<string, number[]>; // une cote par coin et par pas (déjà complétée)
  startEquity: number;
  feeRate: number;
  maxLeverage: number; // sert à la limite par crypto : part × levier max × équité
}

export interface ReplayScenario { name: string; netCap?: number; coinShare?: number }

export interface ReplayRun {
  curve: number[]; // équité à chaque pas
  fees: number;
  netShortSteps: number; // pas où l'exposition nette (avant plafond) est vendeuse
  netRatioMean: number; // exposition nette moyenne (longs − shorts) / équité, avant plafond
  netRatioMin: number;
  netRatioMax: number;
}

/** Positions après chaque ordre dont l'heure est ≤ l'instant du pas. */
export function positionsByStep(grid: number[], orders: ReplayOrder[], coins: string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const c of coins) out[c] = new Array<number>(grid.length).fill(0);
  const cur: Record<string, number> = {};
  let i = 0;
  grid.forEach((t, k) => {
    while (i < orders.length && orders[i].time <= t) {
      cur[orders[i].coin] = (cur[orders[i].coin] ?? 0) + orders[i].sz;
      i += 1;
    }
    for (const c of coins) out[c][k] = cur[c] ?? 0;
  });
  return out;
}

/** Complète les cotes manquantes : la dernière connue, puis la première pour le début de série. */
export function fillPrices(raw: (number | null)[]): number[] {
  const first = raw.find((x) => x !== null && x > 0) ?? 0;
  let last = first;
  return raw.map((x) => {
    if (x !== null && x > 0) last = x;
    return last;
  });
}

export function replayCaps(input: ReplayInput, scenario: Pick<ReplayScenario, 'netCap' | 'coinShare'> = {}): ReplayRun {
  const { grid, orders, prices, startEquity, feeRate, maxLeverage } = input;
  const coins = Object.keys(prices);
  const pos = positionsByStep(grid, orders, coins);
  let equity = startEquity;
  let fees = 0;
  let prev: Record<string, number> = Object.fromEntries(coins.map((c) => [c, 0]));
  const curve = [equity];
  let netShortSteps = 0;
  let ratioSum = 0;
  let ratioMin = Infinity;
  let ratioMax = -Infinity;
  for (let k = 1; k < grid.length; k += 1) {
    for (const c of coins) equity += prev[c] * (prices[c][k] - prices[c][k - 1]);
    const base = Math.max(equity, 1);
    const tgt: Record<string, number> = {};
    for (const c of coins) tgt[c] = pos[c][k];

    // profil de l'exposition nette demandée par les traders, avant tout plafond
    const net0 = coins.reduce((s, c) => s + tgt[c] * prices[c][k], 0);
    const ratio = net0 / base;
    if (net0 < 0) netShortSteps += 1;
    ratioSum += ratio;
    ratioMin = Math.min(ratioMin, ratio);
    ratioMax = Math.max(ratioMax, ratio);

    if (scenario.coinShare !== undefined) {
      const lim = scenario.coinShare * maxLeverage * base;
      for (const c of coins) {
        const n = Math.abs(tgt[c]) * prices[c][k];
        if (n > lim) tgt[c] *= lim / n;
      }
    }
    if (scenario.netCap !== undefined) {
      let longs = 0;
      let shorts = 0;
      for (const c of coins) {
        const n = tgt[c] * prices[c][k];
        if (n > 0) longs += n;
        else shorts -= n;
      }
      const cap = scenario.netCap * base;
      if (Math.abs(longs - shorts) > cap) {
        const dominantShort = shorts > longs;
        const f = ((dominantShort ? longs : shorts) + cap) / (dominantShort ? shorts : longs);
        for (const c of coins) if (dominantShort ? tgt[c] < 0 : tgt[c] > 0) tgt[c] *= f;
      }
    }
    const fee = feeRate * coins.reduce((s, c) => s + Math.abs(tgt[c] - prev[c]) * prices[c][k], 0);
    equity -= fee;
    fees += fee;
    prev = tgt;
    curve.push(equity);
  }
  const steps = Math.max(grid.length - 1, 1);
  return {
    curve, fees, netShortSteps, netRatioMean: ratioSum / steps,
    netRatioMin: Number.isFinite(ratioMin) ? ratioMin : 0, netRatioMax: Number.isFinite(ratioMax) ? ratioMax : 0,
  };
}

/** Pire creux (en part du pic) et pire journée (rendement du début à la fin de chaque jour de `dayOffsetMs` d'avance sur UTC). */
export function curveStats(grid: number[], curve: number[], dayOffsetMs: number): { maxDrawdown: number; worstDay: number; dayReturns: { day: number; ret: number }[] } {
  let peak = curve[0];
  let maxDrawdown = 0;
  for (const e of curve) {
    peak = Math.max(peak, e);
    maxDrawdown = Math.max(maxDrawdown, (peak - e) / peak);
  }
  const days = new Map<number, { first: number; last: number }>();
  grid.forEach((t, k) => {
    const d = Math.floor((t + dayOffsetMs) / 86_400_000);
    const cur = days.get(d);
    if (cur) cur.last = curve[k];
    else days.set(d, { first: curve[k], last: curve[k] });
  });
  const dayReturns = [...days.entries()].map(([day, v]) => ({ day, ret: v.last / v.first - 1 }));
  return { maxDrawdown, worstDay: Math.min(...dayReturns.map((d) => d.ret)), dayReturns };
}

/** Corrélation de Pearson ; null s'il y a moins de 3 points ou une variance nulle. */
export function correlation(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const ma = a.slice(0, n).reduce((s, x) => s + x, 0) / n;
  const mb = b.slice(0, n).reduce((s, x) => s + x, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i += 1) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa === 0 || sbb === 0 ? null : sab / Math.sqrt(saa * sbb);
}

/** Variations entre points espacés de `every` pas. */
export function changes(series: number[], every: number): number[] {
  const out: number[] = [];
  for (let i = every; i < series.length; i += every) out.push(series[i] - series[i - every]);
  return out;
}
