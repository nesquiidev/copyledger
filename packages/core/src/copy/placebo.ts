// packages/core/src/copy/placebo.ts
import { adviceSaved, orderResult, type AdviceRecord } from './advice';
import type { WatchRecord } from './watch';

/** Seuils sous lesquels le contrôle refuse de conclure. */
export const PLACEBO_MIN_VETOS = 20;
export const PLACEBO_MIN_POOL = 20;
/** Un « copier » est comparable à un veto s'il est du même côté (achat ou vente) et demandé à moins de 24 h d'écart. */
const WINDOW_MS = 86_400_000;

export type PlaceboVerdict = 'trop-peu-de-vetos' | 'groupe-trop-petit' | 'au-dessus-du-hasard' | 'indistinguable';

export interface WatchGroup { n: number; saved: number }

export interface PlaceboResult {
  vetos: number; // vetos du superviseur mesurés à 24 h (observation)
  real: number; // ce qu'ils ont évité (> 0) ou fait manquer (< 0)
  positiveVetos: number;
  withoutTop3: number; // le même total sans les trois meilleurs vetos
  candidates: number; // ordres « copier » mesurés
  poolMin: number | null; // plus petit nombre d'ordres comparables trouvé pour un veto
  draws: number;
  placeboMean: number | null;
  placeboP10: number | null;
  placeboP90: number | null;
  shareAtLeastReal: number | null; // part des tirages au moins aussi bons que le réel
  verdict: PlaceboVerdict;
  watch: { validated: WatchGroup; refused: WatchGroup; noVerdict: WatchGroup };
}

/** Un verdict qui mérite une alerte : le contrôle a assez de données pour conclure (dans un sens ou dans l'autre). */
export const placeboConclusive = (verdict: string): boolean => verdict === 'au-dessus-du-hasard' || verdict === 'indistinguable';

/**
 * Comptes à prévenir : verdict concluant et compte jamais prévenu (`notified` : verdict concluant déjà envoyé, par compte).
 * Une seule alerte par compte : un verdict concluant qui en change plus tard ne reprévient pas.
 */
export function placeboToNotify<T extends { id: string; result: { verdict: string } }>(notified: Record<string, string>, results: T[]): T[] {
  return results.filter((r) => placeboConclusive(r.result.verdict) && !placeboConclusive(notified[r.id] ?? ''));
}

/** Générateur pseudo-aléatoire à graine (mulberry32) : un contrôle rejoué sur les mêmes données donne le même résultat. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

/**
 * Les vetos du superviseur font-ils mieux que des réductions de même montant appliquées à des ordres « copier » du même côté, à moins de 24 h d'écart ?
 * Pour chaque veto mesuré, on tire au hasard un ordre « copier » du même côté et demandé à moins de 24 h d'écart ; on prend son
 * rendement par dollar à 24 h, qu'on applique au montant du veto avec le même facteur, puis on additionne ; on répète `draws` fois.
 * Un total réel au-dessus de ces tirages dit autre chose que « le marché a bougé ce jour-là » (même côté, à moins de 24 h d'écart : les fenêtres de mesure de 24 h ne se recouvrent qu'en partie). Compare
 * aussi, pour la veille, ce qu'auraient évité les propositions validées, refusées ou sans verdict.
 */
export function placeboCheck(
  advice: AdviceRecord[], watch: WatchRecord[], feeRate: number, opts: { draws?: number; seed?: number } = {},
): PlaceboResult {
  const draws = opts.draws ?? 5000;
  const rand = rng(opts.seed ?? 1);

  const vetos: { rec: AdviceRecord; saved: number }[] = [];
  const copies: AdviceRecord[] = [];
  for (const r of advice) {
    if (r.mode !== 'observation' || r.px24h === null || !(r.px24h > 0)) continue; // 0 : prix relevé trop tard, hors bilan
    if (r.decision === 'réduire' || r.decision === 'ignorer') {
      const saved = adviceSaved(r, r.px24h, feeRate);
      if (saved !== null) vetos.push({ rec: r, saved });
    } else if (r.decision === 'copier' && r.sz !== 0 && r.refPx > 0) copies.push(r);
  }

  const savedSorted = vetos.map((v) => v.saved).sort((a, b) => b - a);
  const real = savedSorted.reduce((s, x) => s + x, 0);
  const withoutTop3 = savedSorted.slice(3).reduce((s, x) => s + x, 0);
  const pools = vetos.map((v) => copies.filter((c) => (c.sz < 0) === (v.rec.sz < 0) && Math.abs(c.time - v.rec.time) <= WINDOW_MS));
  const poolMin = vetos.length > 0 ? Math.min(...pools.map((p) => p.length)) : null;

  let placeboMean: number | null = null;
  let placeboP10: number | null = null;
  let placeboP90: number | null = null;
  let shareAtLeastReal: number | null = null;
  if (vetos.length > 0 && pools.every((p) => p.length > 0)) {
    const sims: number[] = [];
    for (let d = 0; d < draws; d += 1) {
      let total = 0;
      vetos.forEach((v, i) => {
        const c = pools[i][Math.floor(rand() * pools[i].length)];
        const rate = (orderResult(c, c.px24h, feeRate) ?? 0) / (Math.abs(c.sz) * c.refPx); // rendement par dollar de l'ordre entier
        const kept = v.rec.decision === 'ignorer' ? 0 : (v.rec.factor ?? 1);
        total += -rate * Math.abs(v.rec.sz) * v.rec.refPx * (1 - kept);
      });
      sims.push(total);
    }
    sims.sort((a, b) => a - b);
    placeboMean = sims.reduce((s, x) => s + x, 0) / sims.length;
    placeboP10 = quantile(sims, 0.1);
    placeboP90 = quantile(sims, 0.9);
    shareAtLeastReal = sims.filter((x) => x >= real - 1e-9).length / sims.length;
  }

  let verdict: PlaceboVerdict;
  if (vetos.length < PLACEBO_MIN_VETOS) verdict = 'trop-peu-de-vetos';
  else if (poolMin === null || poolMin < PLACEBO_MIN_POOL || shareAtLeastReal === null) verdict = 'groupe-trop-petit';
  else if (shareAtLeastReal < 0.05 && real > (placeboP90 ?? Infinity)) verdict = 'au-dessus-du-hasard';
  else verdict = 'indistinguable';

  const groups = { validated: { n: 0, saved: 0 }, refused: { n: 0, saved: 0 }, noVerdict: { n: 0, saved: 0 } };
  for (const w of watch) {
    if (w.mode !== 'observation' || w.kind !== 'wallet' || w.measure !== 'ok' || w.result24h === null) continue;
    const g = w.verdict === 'valider' ? groups.validated : w.verdict === 'refuser' ? groups.refused : groups.noVerdict;
    g.n += 1;
    g.saved += -w.result24h;
  }

  return {
    vetos: vetos.length, real, positiveVetos: vetos.filter((v) => v.saved > 0).length, withoutTop3,
    candidates: copies.length, poolMin, draws, placeboMean, placeboP10, placeboP90, shareAtLeastReal, verdict, watch: groups,
  };
}

const usd = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toLocaleString('fr-FR', { maximumFractionDigits: 0 })} $`;

const VERDICT_TEXT: Record<PlaceboVerdict, string> = {
  'trop-peu-de-vetos': `trop peu de vetos (il en faut au moins ${PLACEBO_MIN_VETOS} mesurés à 24 h) : aucune conclusion`,
  'groupe-trop-petit': `trop peu d'ordres « copier » comparables du même côté à moins de 24 h (il en faut au moins ${PLACEBO_MIN_POOL} par veto) : non concluant`,
  'au-dessus-du-hasard': "les vetos font mieux que des réductions de même montant tirées au hasard, du même côté et à moins de 24 h d'écart",
  'indistinguable': "les vetos ne se distinguent pas de réductions de même montant tirées au hasard, du même côté et à moins de 24 h d'écart",
};

export function formatPlacebo(accounts: { label: string; result: PlaceboResult }[], generatedAt: number): string {
  const out = [
    '# Contrôle placebo de l\'effet des agents',
    '',
    `Généré le ${new Date(generatedAt).toISOString().slice(0, 16).replace('T', ' ')} (UTC). Lecture seule, mode observation, mesure à 24 h.`,
    '',
    'Question : l\'effet « avec agents » vient-il des agents, ou du marché des jours concernés ? On compare les vetos du superviseur à des ' +
      'réductions de même montant et de même facteur, appliquées au rendement d\'ordres « copier » du même côté demandés à moins de 24 h d\'écart. Pour la veille : ce qu\'auraient évité ' +
      'les propositions validées, refusées ou sans verdict (si les refusées évitent autant, le choix d\'Opus n\'apporte rien).',
  ];
  for (const { label, result: r } of accounts) {
    out.push('', `## Compte ${label}`, '');
    out.push(`**Verdict superviseur : ${VERDICT_TEXT[r.verdict]}.**`, '');
    out.push(`- Vetos mesurés : ${r.vetos} (${r.positiveVetos} positifs) ; effet réel ${usd(r.real)} ; sans les 3 meilleurs : ${usd(r.withoutTop3)}`);
    if (r.placeboMean !== null && r.placeboP10 !== null && r.placeboP90 !== null && r.shareAtLeastReal !== null) {
      out.push(`- Placebo (${r.draws} tirages, ordres « copier » du même côté à moins de 24 h, au moins ${r.poolMin} par veto) : moyenne ${usd(r.placeboMean)}, ` +
        `10e–90e centile ${usd(r.placeboP10)} / ${usd(r.placeboP90)} ; part des tirages au moins aussi bons que le réel : ${Math.round(r.shareAtLeastReal * 100)} %`);
    } else {
      out.push(`- Placebo : impossible (ordres « copier » mesurés : ${r.candidates}, comparables au plus petit veto : ${r.poolMin ?? 0}).`);
    }
    const w = r.watch;
    out.push(`- Veille (évité si le trader avait été écarté 24 h) : validées ${w.validated.n} → ${usd(w.validated.saved)} ; refusées ${w.refused.n} → ${usd(w.refused.saved)} ; ` +
      `sans verdict ${w.noVerdict.n} → ${usd(w.noVerdict.saved)}.`);
  }
  out.push('', '## Mise en garde', '',
    'Un seul régime de marché à la fois, des événements groupés dans le temps et peu de comparables : ce contrôle donne une tendance, jamais une preuve. ' +
    'Il ne conclut pas sous 20 vetos mesurés ni sous 20 ordres comparables par veto.');
  return out.join('\n') + '\n';
}
