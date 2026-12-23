import { dec2, pct } from '../format';
import { deflatedSharpe, type DeflatedSharpe } from './deflated';

export interface ValidationRow {
  runTime: number;
  address: string;
  status: 'retenu' | 'rejeté';
  rawRank: number;
  scoreRank: number | null;
  score: number | null;
  roi: number | null; // ROI à l'horizon du rapport, null si non mesuré
  atSnapshotValue?: boolean; // ROI rapporté à la valeur à la photo, pas à la valeur moyenne du compte
}

export interface GroupStats {
  n: number;
  mean: number | null;
  median: number | null;
  positiveShare: number | null;
}

export type GroupKey = 'top-score' | 'top-brut' | 'retenus' | 'rejetes' | 'pool';

export type Verdict =
  | 'trop peu de données'
  | 'le score se démarque'
  | 'pas de différence visible'
  | 'le témoin fait mieux';

export interface ValidationReport {
  horizonDays: number;
  groups: { key: GroupKey; label: string; stats: GroupStats }[];
  spearman: { rho: number | null; n: number };
  diff: number | null; // moyenne(top-score) − moyenne(top-brut)
  /** Périodes disjointes où l'écart score − témoin est mesuré (la série qui nourrit le Sharpe déflaté). */
  excessPeriods: number;
  /** Sharpe déflaté de cet écart ; null tant que la série est trop courte ou constante. */
  deflated: DeflatedSharpe | null;
  verdict: Verdict;
  warnings: string[];
}

/** Nombre minimal de traders par groupe comparé pour rendre un verdict (règle de la spec). */
const MIN_VERDICT_TRADERS = 10;
/** Nombre minimal de traders retenus pour calculer la corrélation de rang. */
const MIN_SPEARMAN_TRADERS = 8;
/** Périodes de marché distinctes (fenêtres de l'horizon qui ne se recouvrent pas) exigées avant tout verdict. */
const MIN_PERIODS = 3;
/** Périodes d'écart mesurées exigées avant de calculer le Sharpe déflaté : en dessous, asymétrie et aplatissement ne veulent rien dire. */
const MIN_DSR_PERIODS = 8;
/** Confiance sous laquelle le Sharpe déflaté ne confirme pas un verdict favorable. */
const DSR_CONFIDENCE = 0.95;
const DAY_MS = 86_400_000;
/** Seuil de recoupement entre top-score et top-brut au-delà duquel on avertit. */
const OVERLAP_WARN = 0.5;

const GROUP_KEYS: GroupKey[] = ['top-score', 'top-brut', 'retenus', 'rejetes', 'pool'];

function groupLabel(key: GroupKey, topN: number): string {
  switch (key) {
    case 'top-score': return `Nos ${topN} premiers par score (la copie)`;
    case 'top-brut': return `Témoin : ${topN} premiers du classement brut`;
    case 'retenus': return 'Tous les retenus';
    case 'rejetes': return 'Rejetés par les filtres';
    case 'pool': return 'Tout le pool';
  }
}

/** Appartenance d'une ligne à un groupe, évaluée sur la découverte de cette ligne. */
function inGroup(key: GroupKey, r: ValidationRow, topN: number): boolean {
  switch (key) {
    case 'top-score': return r.status === 'retenu' && r.scoreRank !== null && r.scoreRank <= topN;
    case 'top-brut': return r.rawRank <= topN;
    case 'retenus': return r.status === 'retenu';
    case 'rejetes': return r.status === 'rejeté';
    case 'pool': return true;
  }
}

/** Période (0, 1, 2…) de chaque heure de découverte : une période s'ouvre quand la précédente a au moins `horizonDays` jours. */
function periodOfRuns(runTimes: number[], horizonDays: number): Map<number, number> {
  const sorted = [...new Set(runTimes)].sort((a, b) => a - b);
  const out = new Map<number, number>();
  let index = -1;
  let start = -Infinity;
  for (const t of sorted) {
    if (t - start >= horizonDays * DAY_MS) {
      index += 1;
      start = t;
    }
    out.set(t, index);
  }
  return out;
}

/** Nombre de fenêtres de `horizonDays` jours qui ne se recouvrent pas parmi les heures de découverte données. */
function disjointPeriods(runTimes: number[], horizonDays: number): number {
  return new Set(periodOfRuns(runTimes, horizonDays).values()).size;
}

const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Variance de l'échantillon (dénominateur n − 1) ; suppose n ≥ 2. */
function sampleVariance(xs: number[]): number {
  const m = mean(xs);
  return xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
}

/** Moyenne par trader des valeurs non nulles retenues par `pick` ; les traders sans valeur sont absents. */
function perTrader(rows: ValidationRow[], pick: (r: ValidationRow) => number | null): Map<string, number> {
  const acc = new Map<string, { sum: number; n: number }>();
  for (const r of rows) {
    const v = pick(r);
    if (v === null) continue;
    const a = acc.get(r.address) ?? { sum: 0, n: 0 };
    a.sum += v;
    a.n += 1;
    acc.set(r.address, a);
  }
  return new Map([...acc].map(([k, a]) => [k, a.sum / a.n]));
}

function groupStats(values: number[]): GroupStats {
  if (values.length === 0) return { n: 0, mean: null, median: null, positiveShare: null };
  return {
    n: values.length,
    mean: mean(values),
    median: median(values),
    positiveShare: values.filter((v) => v > 0).length / values.length, // strictement positifs
  };
}

/** Rangs 1..n, les ex æquo recevant la moyenne de leurs rangs. */
function averageRanks(xs: number[]): number[] {
  const idx = xs.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
  const ranks = new Array<number>(xs.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].x === idx[i].x) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k].i] = r;
    i = j + 1;
  }
  return ranks;
}

/** Corrélation de Pearson ; null si l'une des séries est constante (corrélation indéfinie). */
function pearson(x: number[], y: number[]): number | null {
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < x.length; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/**
 * Écart de ROI moyen « nos premiers par score − témoin », une valeur par période disjointe (ordre chronologique).
 * Dans une période, chaque trader compte pour la moyenne de ses ROI, puis on moyenne entre traders.
 * Une période où l'un des deux groupes est vide n'a pas d'écart et est ignorée.
 */
function periodExcess(measured: ValidationRow[], topN: number, horizonDays: number): number[] {
  const rows = measured.filter((r) => inGroup('top-score', r, topN) || inGroup('top-brut', r, topN));
  const periodOf = periodOfRuns(rows.map((r) => r.runTime), horizonDays);
  const out: number[] = [];
  for (const p of [...new Set(periodOf.values())].sort((a, b) => a - b)) {
    const inPeriod = rows.filter((r) => periodOf.get(r.runTime) === p);
    const s = [...perTrader(inPeriod.filter((r) => inGroup('top-score', r, topN)), (r) => r.roi).values()];
    const b = [...perTrader(inPeriod.filter((r) => inGroup('top-brut', r, topN)), (r) => r.roi).values()];
    if (s.length > 0 && b.length > 0) out.push(mean(s) - mean(b));
  }
  return out;
}

/** `trials` : nombre de variantes du score essayées avant de garder celle-ci (1 si on n'en a essayé qu'une). */
export function validationReport(
  rows: ValidationRow[],
  opts: { topN: number; horizonDays: number; trials?: number },
): ValidationReport {
  const { topN, horizonDays } = opts;
  const trials = opts.trials ?? 1;
  const measured = rows.filter((r) => r.roi !== null);

  // Valeur de chaque trader par groupe : moyenne de ses ROI sur les découvertes où il en faisait partie.
  const byGroup = new Map<GroupKey, Map<string, number>>();
  for (const key of GROUP_KEYS) {
    byGroup.set(key, perTrader(measured.filter((r) => inGroup(key, r, topN)), (r) => r.roi));
  }
  const groups = GROUP_KEYS.map((key) => ({
    key,
    label: groupLabel(key, topN),
    stats: groupStats([...byGroup.get(key)!.values()]),
  }));

  // Spearman : score moyen et ROI moyen de chaque trader retenu, sur les seules découvertes où
  // le ROI est mesuré et le score connu (les deux moyennes portent ainsi sur les mêmes jours).
  const paired = measured.filter((r) => r.status === 'retenu' && r.score !== null);
  const meanScore = perTrader(paired, (r) => r.score);
  const meanRoi = perTrader(paired, (r) => r.roi);
  const traders = [...meanScore.keys()];
  const spearman = {
    n: traders.length,
    rho: traders.length < MIN_SPEARMAN_TRADERS
      ? null
      : pearson(
          averageRanks(traders.map((a) => meanScore.get(a)!)),
          averageRanks(traders.map((a) => meanRoi.get(a)!)),
        ),
  };

  // Verdict : comparaison top-score contre top-brut, à l'unité trader.
  const s = [...byGroup.get('top-score')!.values()];
  const b = [...byGroup.get('top-brut')!.values()];
  // diff est rendue dès que les deux groupes ont une moyenne, même si le verdict reste « trop peu ».
  const diff = s.length > 0 && b.length > 0 ? mean(s) - mean(b) : null;
  let verdict: Verdict = 'trop peu de données';
  // Tous les ROI d'une même période partagent le même marché : sans plusieurs périodes, l'écart-type ne voit que
  // la dispersion entre traders et un écart d'exposition au marché passerait pour un talent.
  const periods = disjointPeriods(
    measured.filter((r) => inGroup('top-score', r, topN) || inGroup('top-brut', r, topN)).map((r) => r.runTime),
    horizonDays,
  );
  if (diff !== null && s.length >= MIN_VERDICT_TRADERS && b.length >= MIN_VERDICT_TRADERS && periods >= MIN_PERIODS) {
    const se = Math.sqrt(sampleVariance(s) / s.length + sampleVariance(b) / b.length);
    // Différence nulle : aucune différence, même si se vaut 0 (0 < 0 serait faux).
    // se = 0 et différence non nulle : |diff| < 0 est faux, le verdict suit donc le signe.
    if (diff === 0 || Math.abs(diff) < 2 * se) verdict = 'pas de différence visible';
    else verdict = diff > 0 ? 'le score se démarque' : 'le témoin fait mieux';
  }

  // Sharpe déflaté de l'écart par période : le même verdict, corrigé du nombre de variantes essayées.
  const excess = periodExcess(measured, topN, horizonDays);
  const deflated = excess.length >= MIN_DSR_PERIODS ? deflatedSharpe(excess, trials) : null;

  const warnings: string[] = [];
  if (measured.length === 0) warnings.push(`Aucun ROI mesuré à ${horizonDays} jours pour l'instant.`);
  const fallback = measured.filter((r) => r.atSnapshotValue).length;
  if (fallback > 0) {
    const [mesures, verbe] = fallback > 1 ? ['ROI mesurés', 'sont rapportés'] : ['ROI mesuré', 'est rapporté'];
    warnings.push(
      `${fallback} ${mesures} sur ${measured.length} ${verbe} à la valeur du compte à la photo, faute de série complète : `
      + 'un dépôt ou un retrait pendant la période peut les fausser.',
    );
  }
  if (s.length > 0 && b.length > 0 && periods < MIN_PERIODS) {
    warnings.push(
      `Les mesures ne couvrent que ${periods} période(s) distincte(s) de ${horizonDays} jours (il en faut ${MIN_PERIODS}) : `
      + 'tous les traders ont subi le même marché, aucun verdict n\'est rendu.',
    );
  }
  if (s.length > 0 && b.length > 0 && deflated === null) {
    warnings.push(
      excess.length < MIN_DSR_PERIODS
        ? `Sharpe déflaté non calculé : ${excess.length} période(s) de ${horizonDays} jours avec un écart mesuré, `
          + `il en faut ${MIN_DSR_PERIODS}.`
        : 'Sharpe déflaté non calculé : l\'écart est identique d\'une période à l\'autre.',
    );
  }
  if (verdict === 'le score se démarque' && deflated !== null && deflated.dsr < DSR_CONFIDENCE) {
    warnings.push(
      'Le verdict « le score se démarque » n\'est pas confirmé par le Sharpe déflaté : '
      + `${pct(deflated.dsr)} de confiance que l'écart dépasse ce que le hasard donnerait en gardant la meilleure de `
      + `${deflated.trials} variante${deflated.trials > 1 ? 's' : ''} du score (il en faut ${pct(DSR_CONFIDENCE)}).`,
    );
  }
  if (s.length > 0 && b.length > 0) {
    warnings.push(
      'Le verdict traite nos premiers par score et le témoin comme des groupes indépendants, '
      + 'alors qu\'ils peuvent contenir les mêmes traders : l\'écart-type est approximatif.',
    );
    const brut = byGroup.get('top-brut')!;
    const common = [...byGroup.get('top-score')!.keys()].filter((a) => brut.has(a)).length;
    const overlap = common / Math.min(s.length, b.length);
    if (overlap > OVERLAP_WARN) {
      warnings.push(
        `Nos premiers par score et le témoin se recoupent à ${pct(overlap)} `
        + `(${common} traders en commun) : la comparaison départage peu de traders.`,
      );
    }
  }

  return { horizonDays, groups, spearman, diff, excessPeriods: excess.length, deflated, verdict, warnings };
}

/** Pourcentage signé à une décimale, virgule française : « +10,0 % ». */
function signedPct1(x: number): string {
  const v = Math.round(x * 1000) / 10;
  const z = v === 0 ? 0 : v; // évite « -0,0 % »
  return `${z >= 0 ? '+' : ''}${z.toFixed(1).replace('.', ',')} %`;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10); // date UTC

const VERDICT_TEXT: Record<Verdict, string> = {
  'trop peu de données': 'il n\'y a pas encore assez de traders mesurés, sur assez de périodes distinctes, pour conclure',
  'le score se démarque': 'nos premiers par score font mieux que le témoin, au-delà de deux écarts-types (indication, pas un test rigoureux)',
  'pas de différence visible': 'l\'écart avec le témoin reste dans le bruit (moins de deux écarts-types)',
  'le témoin fait mieux': 'le témoin fait mieux que nos premiers par score, au-delà de deux écarts-types (indication, pas un test rigoureux)',
};

/** Ligne du Sharpe déflaté : ce que vaut l'écart score − témoin une fois corrigé du nombre de variantes essayées. */
export function deflatedLine(r: ValidationReport): string {
  const d = r.deflated;
  if (d === null && r.excessPeriods >= MIN_DSR_PERIODS) {
    return 'Sharpe déflaté : non calculé (l\'écart est identique d\'une période à l\'autre).';
  }
  if (d === null) {
    return `Sharpe déflaté : non calculé (${r.excessPeriods} période(s) de ${r.horizonDays} jours avec un écart mesuré, `
      + `il en faut ${MIN_DSR_PERIODS}).`;
  }
  const essais = `${d.trials} variante${d.trials > 1 ? 's' : ''} du score essayée${d.trials > 1 ? 's' : ''}`;
  const reste = d.minPeriods === null
    ? 'Le Sharpe observé ne dépasse pas celui du hasard pour l\'instant : la durée requise ne peut pas être estimée.'
    : `Il faudrait au plus ${Math.ceil(d.minPeriods)} périodes pour atteindre ${pct(DSR_CONFIDENCE)} de confiance à ce Sharpe.`;
  return `Sharpe déflaté de l'écart score − témoin : Sharpe ${dec2(d.sr)} par période de ${r.horizonDays} jours, `
    + `sur ${d.periods} périodes ; ${pct(d.dsr)} de confiance après ${essais} `
    + `(${pct(d.psr)} sans en tenir compte, le hasard donnerait un Sharpe de ${dec2(d.sr0)}). ${reste}`;
}

/** Rapport Markdown en français, une section par horizon. */
export function formatValidationReport(
  reports: ValidationReport[],
  meta: { generatedAt: number; runs: number; firstRun: number | null; lastRun: number | null; traders: number },
): string {
  const out: string[] = ['# Validation du score', ''];
  out.push(`Généré le ${new Date(meta.generatedAt).toISOString().slice(0, 16).replace('T', ' ')} (UTC).`, '');
  if (meta.runs === 0 || meta.firstRun === null || meta.lastRun === null) {
    out.push('Aucune découverte enregistrée pour l\'instant : rien à mesurer.', '');
  } else {
    out.push(
      `${meta.runs} découvertes du ${day(meta.firstRun)} au ${day(meta.lastRun)}, `
      + `${meta.traders} traders distincts.`,
      '',
    );
  }

  for (const r of reports) {
    out.push(`## Horizon ${r.horizonDays} jours`, '');
    out.push('| Groupe | Traders | ROI moyen | ROI médian | Part de gagnants |');
    out.push('|---|---:|---:|---:|---:|');
    for (const g of r.groups) {
      const st = g.stats;
      out.push(
        `| ${g.label} | ${st.n} | ${st.mean === null ? '—' : signedPct1(st.mean)} | `
        + `${st.median === null ? '—' : signedPct1(st.median)} | `
        + `${st.positiveShare === null ? '—' : pct(st.positiveShare)} |`,
      );
    }
    out.push('');
    out.push(
      r.spearman.rho === null
        ? `Corrélation de Spearman (score moyen contre ROI moyen des retenus) : non calculée `
          + `(${r.spearman.n} traders, il en faut ${MIN_SPEARMAN_TRADERS}).`
        : `Corrélation de Spearman (score moyen contre ROI moyen des retenus) : `
          + `${dec2(r.spearman.rho)} sur ${r.spearman.n} traders.`,
    );
    if (r.diff !== null) out.push('', `Écart de ROI moyen, score moins témoin : ${signedPct1(r.diff)}.`);
    out.push('', deflatedLine(r));
    out.push('', `**Verdict : ${r.verdict}** — ${VERDICT_TEXT[r.verdict]}.`, '');
    if (r.warnings.length > 0) {
      out.push('Avertissements :', '');
      for (const w of r.warnings) out.push(`- ${w}`);
      out.push('');
    }
  }

  out.push(
    '## Mise en garde',
    '',
    'L\'échantillon est petit et les mêmes traders reviennent d\'une découverte à l\'autre ; '
    + 'nos premiers par score et le témoin se recoupent en partie. Le gain mesuré exclut les dépôts et retraits '
    + 'de fonds et il est rapporté à la valeur moyenne du compte sur la période (à sa valeur à la photo quand la série '
    + 'est incomplète, ce que dit la note de la mesure) ; cette valeur moyenne contient les gains accumulés, '
    + 'donc elle sous-estime un peu le ROI des traders qui gagnent beaucoup. Ce rapport indique une tendance, '
    + 'il ne la prouve pas.',
    '',
  );
  return out.join('\n');
}
