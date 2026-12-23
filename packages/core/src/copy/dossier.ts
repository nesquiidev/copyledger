// packages/core/src/copy/dossier.ts
// Dossier de décision : ce qu'il faut avoir sous les yeux à la date où l'on décide de passer (ou non) au réel.
// Logique pure (les lectures de base sont dans le worker) : performance d'un compte, trous de service, mise en forme.
import { parisDay } from './account';
import { PLACEBO_MIN_POOL, type PlaceboResult } from './placebo';

/** Un trou d'au moins 10 min entre deux relevés d'équité compte comme « court » jusqu'à 1 h, « long » au-delà. */
export const GAP_MIN_MS = 10 * 60_000;
export const GAP_LONG_MS = 60 * 60_000;
/** En dessous de ce nombre de jours de données, le dossier prévient que la durée est courte. */
export const DOSSIER_MIN_DAYS = 14;
/** Date prévue de la décision (AAAA-MM-JJ). */
export const DECISION_DATE = '2027-01-16';

const DAY = 86_400_000;
/** Fenêtre des trous récents : le service est-il stable maintenant ? */
export const RECENT_GAPS_MS = 2 * DAY;

export interface Gaps {
  short: number;
  long: number;
  totalMs: number;
  longestMs: number;
  spanMs: number; // durée observée, à laquelle rapporter totalMs
  openMs: number; // durée entière du trou en cours, 0 s'il n'y en a pas
  moveUsd: number; // somme des variations d'équité des trous terminés et entièrement dans la fenêtre
  worstMoveUsd: number; // plus forte perte sur un seul de ces trous (<= 0), 0 si aucun n'a perdu
}

/**
 * Trous de service vus dans la série d'équité triée par date (le service valorise le compte à chaque cycle : un trou = pas
 * de valorisation). Un trou compte s'il finit après `since` : court ou long selon sa durée entière, mais seule la partie
 * située après `since` entre dans totalMs et longestMs. Avec `until`, l'absence de relevé jusque-là est un trou en cours.
 * moveUsd et worstMoveUsd comparent l'équité avant et après chaque trou : ni le trou en cours (pas de relevé après) ni un
 * trou commencé avant `since` (sa variation ne se découpe pas) n'y entrent. Sans `equity`, ils restent à 0.
 */
export function equityGaps(equity: { time: number; equity?: number }[], window: { since?: number; until?: number } = {}): Gaps {
  const g: Gaps = { short: 0, long: 0, totalMs: 0, longestMs: 0, spanMs: 0, openMs: 0, moveUsd: 0, worstMoveUsd: 0 };
  const first = equity[0];
  const last = equity.at(-1);
  if (!first || !last) return g;
  const since = window.since ?? -Infinity;
  const add = (from: number, to: number): boolean => {
    const d = to - from;
    if (d < GAP_MIN_MS || to <= since) return false;
    if (d >= GAP_LONG_MS) g.long += 1; else g.short += 1;
    const inside = to - Math.max(from, since);
    g.totalMs += inside;
    g.longestMs = Math.max(g.longestMs, inside);
    return true;
  };
  for (let i = 1; i < equity.length; i++) {
    const before = equity[i - 1]!;
    const after = equity[i]!;
    if (!add(before.time, after.time) || before.time < since || before.equity === undefined || after.equity === undefined) continue;
    const move = after.equity - before.equity;
    g.moveUsd += move;
    g.worstMoveUsd = Math.min(g.worstMoveUsd, move);
  }
  if (window.until !== undefined && add(last.time, window.until)) g.openMs = window.until - last.time;
  g.spanMs = Math.max(0, Math.max(window.until ?? last.time, last.time) - Math.max(first.time, since));
  return g;
}

export interface PerformanceInput {
  startingCapital: number;
  equity: { time: number; equity: number }[];
  orders: { sz: number; avgPx: number; fee: number; slippage: number }[];
  funding: number;
}

export interface AccountPerformance {
  finalEquity: number;
  returnPct: number;
  peakEquity: number;
  maxDrawdownPct: number;
  days: number;
  orders: number;
  volume: number;
  fees: number;
  slippage: number;
  funding: number;
}

/** Rendement, plus haut, pire baisse depuis un sommet (le capital de départ compte comme premier sommet), coûts. */
export function accountPerformance(i: PerformanceInput): AccountPerformance {
  const first = i.equity[0];
  const last = i.equity.at(-1);
  const finalEquity = last?.equity ?? i.startingCapital;
  let peak = i.startingCapital;
  let maxDd = 0;
  for (const p of i.equity) {
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - p.equity) / peak);
  }
  return {
    finalEquity,
    returnPct: i.startingCapital > 0 ? (finalEquity / i.startingCapital - 1) * 100 : 0,
    peakEquity: peak,
    maxDrawdownPct: maxDd * 100,
    days: first && last ? (last.time - first.time) / DAY : 0,
    orders: i.orders.length,
    volume: i.orders.reduce((s, o) => s + Math.abs(o.sz) * o.avgPx, 0),
    fees: i.orders.reduce((s, o) => s + o.fee, 0),
    slippage: i.orders.reduce((s, o) => s + o.slippage, 0),
    funding: i.funding,
  };
}

/** Frais et glissement ramenés à 30 jours, en % du capital de départ. null sous un jour de données : trop court pour projeter. */
export function costPctPer30Days(p: Pick<AccountPerformance, 'fees' | 'slippage' | 'days'>, startingCapital: number): number | null {
  if (p.days < 1 || startingCapital <= 0) return null;
  return ((p.fees + p.slippage) / startingCapital) * (30 / p.days) * 100;
}

export interface DayResult { day: number; pct: number } // day : minuit UTC du jour mesuré

export interface DailyResults { days: number; wins: number; losses: number; worst: DayResult | null; best: DayResult | null }

/**
 * Résultat de chaque jour UTC complet : dernier relevé du jour contre dernier relevé de la veille (série triée par date).
 * Le premier jour (entamé) et le jour en cours ne comptent pas, ni un jour dont la veille n'a aucun relevé.
 */
export function dailyResults(equity: PerformanceInput['equity']): DailyResults {
  const closes = new Map<number, number>();
  for (const p of equity) closes.set(Math.floor(p.time / DAY) * DAY, p.equity);
  const r: DailyResults = { days: 0, wins: 0, losses: 0, worst: null, best: null };
  for (const [day, close] of [...closes].slice(0, -1)) {
    const before = closes.get(day - DAY);
    if (before === undefined || before <= 0) continue;
    const pct = (close / before - 1) * 100;
    r.days += 1;
    if (pct > 0) r.wins += 1;
    if (pct < 0) r.losses += 1;
    if (!r.worst || pct < r.worst.pct) r.worst = { day, pct };
    if (!r.best || pct > r.best.pct) r.best = { day, pct };
  }
  return r;
}

export interface StopOverrun {
  stopPct: number; // seuil du stop, en fraction (0,05 = 5 %)
  days: number; // jours observés
  hit: number; // jours où le plus bas a atteint le seuil
  worstLow: DayResult | null; // pire creux dans un jour, tous jours confondus
  worstClose: DayResult | null; // pire dernier relevé parmi les jours au seuil
}

/**
 * Jusqu'où la perte d'un jour est allée malgré le stop journalier (série triée par date). Comme le moteur : jours à l'heure
 * de Paris, référence au premier relevé du jour, même condition que le stop. Premier jour et jour en cours comptés.
 */
export function dailyStopOverrun(equity: PerformanceInput['equity'], stopPct: number): StopOverrun {
  const byDay = new Map<string, { start: number; low: number; close: number }>();
  for (const p of equity) {
    const key = parisDay(p.time);
    const d = byDay.get(key);
    if (!d) byDay.set(key, { start: p.equity, low: p.equity, close: p.equity });
    else {
      d.low = Math.min(d.low, p.equity);
      d.close = p.equity;
    }
  }
  const r: StopOverrun = { stopPct, days: 0, hit: 0, worstLow: null, worstClose: null };
  for (const [key, d] of byDay) {
    if (d.start <= 0) continue;
    const day = Date.parse(key);
    const low = (d.low / d.start - 1) * 100;
    r.days += 1;
    if (!r.worstLow || low < r.worstLow.pct) r.worstLow = { day, pct: low };
    if (d.low > d.start * (1 - stopPct)) continue;
    r.hit += 1;
    const close = (d.close / d.start - 1) * 100;
    if (!r.worstClose || close < r.worstClose.pct) r.worstClose = { day, pct: close };
  }
  return r;
}

export interface PeriodResult { returnPct: number; maxDrawdownPct: number }

export interface SamePeriod { from: number; days: number; control: PeriodResult; demo: PeriodResult }

/**
 * Compare une démo au témoin sur la même période (séries triées par date). Rendement et pire baisse partent du premier
 * relevé de chacun dans la période, pas du capital de départ. Les premiers relevés des deux séries sont écartés d'au plus
 * GAP_MIN_MS, les derniers aussi : la période se resserre tant qu'un trou au bord l'empêche. null s'il n'y a pas de quoi
 * comparer.
 */
export function samePeriod(control: PerformanceInput['equity'], demo: PerformanceInput['equity']): SamePeriod | null {
  const controlFirst = control[0];
  const controlLast = control.at(-1);
  const demoFirst = demo[0];
  const demoLast = demo.at(-1);
  if (!controlFirst || !controlLast || !demoFirst || !demoLast) return null;
  let from = Math.max(controlFirst.time, demoFirst.time);
  let to = Math.min(controlLast.time, demoLast.time);
  const measure = (equity: PerformanceInput['equity']): PeriodResult | null => {
    const first = equity[0];
    if (!first || first.equity <= 0) return null;
    const p = accountPerformance({ startingCapital: first.equity, equity, orders: [], funding: 0 });
    return { returnPct: p.returnPct, maxDrawdownPct: p.maxDrawdownPct };
  };
  // Chaque tour sans retour écarte au moins un relevé : la boucle finit.
  for (;;) {
    const inPeriod = (p: { time: number }) => p.time >= from && p.time <= to;
    const c = control.filter(inPeriod);
    const d = demo.filter(inPeriod);
    if (c.length < 2 || d.length < 2) return null;
    const firsts = [c[0]!.time, d[0]!.time] as const;
    const lasts = [c.at(-1)!.time, d.at(-1)!.time] as const;
    const startApart = Math.abs(firsts[0] - firsts[1]) > GAP_MIN_MS;
    const endApart = Math.abs(lasts[0] - lasts[1]) > GAP_MIN_MS;
    if (startApart) from = Math.max(...firsts);
    if (endApart) to = Math.min(...lasts);
    if (startApart || endApart) continue;
    const controlResult = measure(c);
    const demoResult = measure(d);
    if (!controlResult || !demoResult) return null;
    const start = Math.max(...firsts);
    const end = Math.min(...lasts);
    if (end <= start) return null;
    return { from: start, days: (end - start) / DAY, control: controlResult, demo: demoResult };
  }
}

/** Prix du BTC relevés au moment des ordres BTC du témoin, triés par date, au format d'une série d'équité. */
export function btcPrices(orders: { time: number; coin: string; midPx: number }[]): PerformanceInput['equity'] {
  return orders.filter((o) => o.coin === 'BTC' && o.midPx > 0).map((o) => ({ time: o.time, equity: o.midPx }))
    .sort((a, b) => a.time - b.time);
}

/**
 * Compare chaque compte (témoin compris) au BTC gardé sur la même période. Dans le résultat de `samePeriod`, `control`
 * désigne ici le BTC et `demo` le compte.
 */
export function compareToBtc(
  btc: PerformanceInput['equity'], accounts: { label: string; equity: PerformanceInput['equity'] }[],
): { label: string; result: SamePeriod | null }[] {
  return accounts.map(({ label, equity }) => ({ label, result: samePeriod(btc, equity) }));
}

export interface DossierAccount {
  label: string;
  startingCapital: number;
  performance: AccountPerformance;
  gaps: Gaps;
  recentGaps: Gaps; // les 48 dernières heures seulement : le service est-il stable maintenant ?
  daily: DailyResults;
  stops: number; // arrêts de la journée déclenchés depuis le début
  exposure: number | null; // exposition actuelle, en multiple de l'équité
}

export interface DossierInput {
  generatedAt: number;
  decisionDate: string;
  accounts: DossierAccount[];
  agents: { superviseur: { net: number; n: number }; veille: { net: number; n: number } };
  agentsAccount?: string; // compte sur lequel l'effet des agents est mesuré
  placebo: string; // texte Markdown du contrôle placebo
  validation: string; // texte Markdown de la validation du score
  placeboConclusive?: boolean;
  scoreConclusive?: boolean;
  /** Chaque démo autre que le témoin, comparée à lui sur la même période. */
  comparisons?: { controlLabel: string; demos: { label: string; result: SamePeriod | null }[] };
  /** Chaque compte, témoin compris, comparé au BTC gardé sans levier sur la même période. */
  btc?: { label: string; result: SamePeriod | null }[];
  /** Pour chaque compte, jusqu'où la perte d'un jour est allée malgré le stop journalier. */
  stopOverrun?: { label: string; result: StopOverrun | null }[]; // null : mesure impossible pour ce compte
}

const space = (s: string) => s.replace(/[  ]/g, ' ');
const num = (x: number, d = 0) => space(x.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }));
const signed = (x: number, d = 0) => `${x >= 0 ? '+' : '−'}${num(Math.abs(x), d)}`;
const usd = (x: number, d = 0) => `${signed(x, d)} $`;
const hours = (ms: number) => (ms >= 3_600_000 ? `${num(ms / 3_600_000, 1)} h` : `${Math.round(ms / 60_000)} min`);
const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const dayCell = (d: DayResult | null) => (d ? `${signed(d.pct, 1)} % (${new Date(d.day).toISOString().slice(8, 10)}/${new Date(d.day).toISOString().slice(5, 7)})` : '—');
const count = (g: Gaps) => `${g.short} ${g.short > 1 ? 'courts' : 'court'}, ${g.long} ${g.long > 1 ? 'longs' : 'long'}`;
const total = (g: Gaps) => `${hours(g.totalMs)} au total${g.spanMs > 0 ? ` (${num((g.totalMs / g.spanMs) * 100, 1)} % du temps observé)` : ''}`;

/** Au moins un trou fini : le trou en cours, compté dans short ou long, n'a pas encore de variation d'équité. */
const closedGaps = (g: Gaps) => g.short + g.long - (g.openMs > 0 ? 1 : 0) > 0;

/** Ce que les positions figées ont gagné ou perdu pendant les trous terminés, à côté du résultat total. */
function moveText(a: DossierAccount): string {
  const g = a.gaps;
  if (!closedGaps(g)) return '';
  const worst = g.worstMoveUsd < 0 ? ` ; plus forte perte sur un seul trou : ${usd(g.worstMoveUsd, 2)}` : '';
  return ` Variation de l'équité pendant les trous terminés : ${usd(g.moveUsd, 2)} (résultat total depuis le départ : ${usd(a.performance.finalEquity - a.startingCapital, 2)})${worst}.`;
}

/** Trous des 48 dernières heures. Un compte plus jeune que la fenêtre le dit : « aucun » ne porterait que sur sa durée. */
function recentText(r: Gaps): string {
  if (r.spanMs === 0) return 'aucun relevé';
  if (r.short + r.long > 0) return `${count(r)}, ${total(r)}`;
  return r.spanMs < RECENT_GAPS_MS ? `aucun (${hours(r.spanMs)} observées seulement)` : 'aucun';
}

function comparisonSection(c: DossierInput['comparisons']): string[] {
  if (!c || c.demos.length === 0) return [];
  const out = ['', `## À période égale avec le témoin (${c.controlLabel})`, '',
    'Les démos n\'ont pas démarré le même jour : chacune est ici comparée au témoin sur la même période. Le compte le plus ancien entre dans la période avec des positions déjà ouvertes : c\'est une tendance, pas une preuve.'];
  const rows: string[] = [];
  const without: string[] = [];
  for (const { label, result: r } of c.demos) {
    if (!r) {
      without.push(`${label} : pas de période commune avec le témoin.`);
      continue;
    }
    rows.push(`| ${label} | ${minute(r.from)} | ${num(r.days, 1)} | ${signed(r.demo.returnPct, 1)} % | ${signed(r.control.returnPct, 1)} % | ${signed(r.demo.returnPct - r.control.returnPct, 1)} pts | ${num(r.demo.maxDrawdownPct, 1)} % | ${num(r.control.maxDrawdownPct, 1)} % |`);
  }
  if (rows.length) {
    out.push('', '| Compte | Depuis (UTC) | Jours | Rendement | Rendement témoin | Écart (démo − témoin) | Pire baisse | Pire baisse témoin |',
      '|---|---|---:|---:|---:|---:|---:|---:|', ...rows);
  }
  for (const line of without) out.push('', line);
  return out;
}

function btcSection(btc: DossierInput['btc']): string[] {
  if (!btc || btc.length === 0) return [];
  const out = ['', '## Face au BTC gardé sur la même période', '',
    'Ce qu\'aurait donné le même argent placé en BTC, sans levier ni copie. Le BTC n\'est relevé qu\'aux ordres du témoin : sa pire baisse peut donc être sous-estimée. La période commence et finit à un ordre BTC du témoin (voir « Depuis » et « Jusqu\'à ») : le « Rendement » peut donc différer de celui depuis le début. Les frais et le funding d\'une détention ne sont pas comptés. Sur si peu de jours, c\'est une tendance, pas une preuve.'];
  const rows: string[] = [];
  const without: string[] = [];
  for (const { label, result: r } of btc) {
    if (!r) {
      without.push(`${label} : pas assez de relevés communs avec le BTC.`);
      continue;
    }
    const to = Math.round(r.from + r.days * DAY);
    rows.push(`| ${label} | ${minute(r.from)} | ${minute(to)} | ${num(r.days, 1)} | ${signed(r.demo.returnPct, 1)} % | ${signed(r.control.returnPct, 1)} % | ${signed(r.demo.returnPct - r.control.returnPct, 1)} pts | ${num(r.demo.maxDrawdownPct, 1)} % | ${num(r.control.maxDrawdownPct, 1)} % |`);
  }
  if (rows.length) {
    out.push('', '| Compte | Depuis (UTC) | Jusqu\'à (UTC) | Jours | Rendement | BTC gardé | Écart (démo − BTC) | Pire baisse | Pire baisse BTC |',
      '|---|---|---|---:|---:|---:|---:|---:|---:|', ...rows);
  }
  for (const line of without) out.push('', line);
  return out;
}

function stopSection(stops: DossierInput['stopOverrun']): string[] {
  if (!stops || stops.length === 0) return [];
  const out = ['', '## Stop journalier : jusqu\'où la perte est allée', '',
    'Le stop bloque les augmentations jusqu\'au lendemain mais ne ferme aucune position de lui-même. Les chiffres diffèrent de « Jour par jour » : ici les jours sont à l\'heure de Paris (et non UTC), partent de leur premier relevé (et non de la clôture de la veille), premier jour et jour en cours compris. Le creux est mesuré sur un relevé par minute : un creux pendant un trou de service n\'y est pas, et la perte d\'un trou à cheval sur minuit n\'est comptée dans aucun jour. Le seuil utilisé est celui réglé aujourd\'hui. « Jours au seuil ou au-delà » peut différer de la colonne « Arrêts du jour ». Pour le jour en cours, la « fin » est le dernier relevé.'];
  const rows: string[] = [];
  const without: string[] = [];
  for (const { label, result: r } of stops) {
    if (!r) {
      without.push(`${label} : mesure indisponible.`);
      continue;
    }
    rows.push(`| ${label} | −${space((r.stopPct * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 }))} % | ${r.days} | ${r.hit} | ${dayCell(r.worstLow)} | ${dayCell(r.worstClose)} |`);
  }
  if (rows.length) {
    out.push('', '| Compte | Seuil du stop | Jours observés | Jours au seuil ou au-delà | Pire creux dans un jour | Pire fin d\'un de ces jours |',
      '|---|---:|---:|---:|---:|---:|', ...rows);
  }
  for (const line of without) out.push('', line);
  return out;
}

/** Abaisse d'un niveau les titres d'un rapport inséré et retire son titre principal. */
function embed(md: string): string {
  return space(md).split('\n').filter((l) => !/^# /.test(l)).map((l) => (/^#{2,5} /.test(l) ? `#${l}` : l)).join('\n').trim();
}

/** Ce qui empêche encore de conclure, une phrase par manque. */
export function dossierMissing(i: { accounts: Pick<DossierAccount, 'performance'>[]; placeboConclusive?: boolean; scoreConclusive?: boolean }): string[] {
  const out: string[] = [];
  const shortest = i.accounts.length ? Math.min(...i.accounts.map((a) => a.performance.days)) : 0;
  if (shortest < DOSSIER_MIN_DAYS) out.push(`Durée : ${num(shortest, 1)} jours de données seulement (moins de ${DOSSIER_MIN_DAYS}).`);
  if (i.placeboConclusive === false) out.push('Contrôle placebo : pas concluant (trop peu de vetos ou d\'ordres comparables). On ne sait pas si l\'effet des agents vient d\'eux ou du marché.');
  if (i.scoreConclusive === false) out.push('Validation du score : pas concluante (trop peu de traders mesurés). On ne sait pas si le score fait mieux que le classement brut.');
  return out;
}

/** L'effet des agents d'un compte mis à côté du hasard, une phrase par constat. */
export function placeboFacts(r: PlaceboResult): string[] {
  const out: string[] = [];
  const s = r.vetos > 1 ? 's' : '';
  if (r.vetos === 0) out.push('Aucun veto mesuré.');
  else {
    const top = r.vetos > 3 ? ` ; sans les 3 meilleurs : ${usd(r.withoutTop3)}` : '';
    out.push(`Effet réel de ${r.vetos} veto${s} : ${usd(r.real)}${top}.`);
  }
  if (r.placeboMean !== null && r.shareAtLeastReal !== null) {
    out.push(`Des réductions de même montant tirées au hasard auraient fait en moyenne ${usd(r.placeboMean)} ; ` +
      `${num(r.shareAtLeastReal * 100)} % des tirages sont au moins aussi bons que ${r.vetos > 1 ? 'les vetos' : 'le veto'}.`);
    if (r.poolMin !== null && r.poolMin < PLACEBO_MIN_POOL) {
      out.push(`Comparaison fragile : un veto n'a que ${r.poolMin} ordre${r.poolMin > 1 ? 's' : ''} comparable${r.poolMin > 1 ? 's' : ''} (${PLACEBO_MIN_POOL} attendus).`);
    }
  } else if (r.vetos > 0) {
    out.push('Comparaison au hasard impossible : pas assez d\'ordres « copier » comparables.');
  }
  const { validated, refused } = r.watch;
  if (validated.n + refused.n > 0) {
    const group = (g: typeof validated) => (g.n === 0 ? 'aucune' : `${usd(g.saved)} sur ${g.n} cas (${usd(g.saved / g.n)} par cas)`);
    out.push(`Veille, ce qu'écarter le trader 24 h aurait évité (+) ou fait manquer (−). Propositions validées par Opus : ${group(validated)} ; refusées : ${group(refused)}.`);
  }
  return out;
}

export function formatDossier(i: DossierInput): string {
  const out: string[] = [
    '# Dossier de décision',
    '',
    `Généré le ${new Date(i.generatedAt).toISOString().slice(0, 16).replace('T', ' ')} (UTC). Décision prévue le ${i.decisionDate}. Lecture seule : démos simulées, aucun argent réel engagé.`,
    '',
    '## Les comptes',
    '',
    '| Compte | Capital | Équité | Rendement | Pire baisse | Exposition | Jours |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const a of i.accounts) {
    const p = a.performance;
    out.push(`| ${a.label} | ${num(a.startingCapital)} $ | ${num(p.finalEquity, 2)} $ | ${signed(p.returnPct, 1)} % | ${num(p.maxDrawdownPct, 1)} % | ${a.exposure === null ? '—' : `${num(a.exposure, 2)}×`} | ${num(p.days, 1)} |`);
  }
  out.push(...comparisonSection(i.comparisons));
  out.push(...btcSection(i.btc));
  out.push('', '## Coûts et activité', '', '| Compte | Ordres | Volume | Frais | Glissement | Coût sur 30 j | Funding | Arrêts du jour |', '|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const a of i.accounts) {
    const p = a.performance;
    const cost = costPctPer30Days(p, a.startingCapital);
    out.push(`| ${a.label} | ${num(p.orders)} | ${num(p.volume)} $ | ${num(p.fees, 2)} $ | ${num(p.slippage, 2)} $ | ${cost === null ? '—' : `${num(cost, 1)} %`} | ${usd(p.funding, 2)} | ${a.stops} |`);
  }
  out.push('', '« Coût sur 30 j » : frais et glissement au rythme observé, en % du capital de départ, funding à part. Ils sont déjà déduits de l\'équité.');
  out.push('', '## Jour par jour', '',
    'Jours UTC complets, d\'une clôture à la suivante. Le premier jour et le jour en cours ne sont pas comptés.', '',
    '| Compte | Jours | Gagnants | Perdants | Pire jour | Meilleur jour |', '|---|---:|---:|---:|---:|---:|');
  for (const { label, daily: d } of i.accounts) {
    out.push(`| ${label} | ${d.days} | ${d.wins} | ${d.losses} | ${dayCell(d.worst)} | ${dayCell(d.best)} |`);
  }
  out.push(...stopSection(i.stopOverrun));
  out.push('', '## Trous de service', '',
    'Vus dans les relevés d\'équité : un trou de 10 min à 1 h est « court », 1 h et plus est « long » (Mac en veille, redémarrage, coupure réseau). Pendant un trou, les copies ne suivent pas le trader. Les coupures de moins de 10 min ne sont pas comptées. Un trou commencé avant les 48 dernières heures y est compté, mais seule sa partie dans les 48 h entre dans le total. La variation d\'équité pendant un trou est ce que les positions figées ont gagné ou perdu (sans le funding des heures manquées ; une liquidation à la reprise y est comprise, frais et glissement inclus), pas l\'écart avec ce que la copie aurait fait sans le trou : cet écart peut être dans un sens comme dans l\'autre.', '');
  for (const a of i.accounts) {
    const g = a.gaps;
    const open = g.openMs > 0 ? ` Trou en cours : aucun relevé depuis ${hours(g.openMs)}.` : '';
    out.push(`- ${a.label} : ${count(g)}, ${total(g)}, le plus long ${hours(g.longestMs)}. Sur les 48 dernières heures : ${recentText(a.recentGaps)}.${moveText(a)}${open}`);
  }
  const a = i.agents;
  out.push('', '## Effet des agents (mesuré à 24 h, mode observation)', '',
    `- Superviseur : ${usd(a.superviseur.net)} sur ${a.superviseur.n} événements mesurés.`,
    `- Veille : ${usd(a.veille.net)} sur ${a.veille.n} événements mesurés.`,
    '',
    `${i.agentsAccount ? `Mesuré sur le compte ${i.agentsAccount} seulement. ` : ''}En observation, les avis ne sont pas appliqués : ce sont des montants **qui auraient** été évités (+) ou manqués (−). Le contrôle placebo ci-dessous dit si c'est mieux que le hasard.`);
  out.push('', '## Contrôle placebo', '', embed(i.placebo), '', '## Validation du score', '', embed(i.validation));
  const m = dossierMissing(i);
  if (m.length) out.push('', '## Ce qui manque pour conclure', '', ...m.map((x) => `- ${x}`));
  return out.join('\n') + '\n';
}
