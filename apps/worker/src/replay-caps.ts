// Rejeu d'un compte de copie avec des plafonds d'exposition (net, part par crypto), à partir de ses ordres et des bougies publiques
// d'Hyperliquid (15 min). Lancé à la main : `pnpm replay:caps [--account <id>]` (défaut : le compte principal).
// Lecture seule des bases ; seul appel réseau : l'API publique des bougies (nom de crypto et bornes de temps, rien d'autre).
// Écrit data/replay-plafonds-<compte>.md. Approximation : voir les limites rappelées dans le rapport.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accountCopyConfig, loadConfig } from '@copyledger/core/config';
import {
  changes, correlation, curveStats, fillPrices, replayCaps, type ReplayInput, type ReplayScenario,
} from '@copyledger/core/copy';
import { openDbReadonly } from '@copyledger/core/db';
import { fromRoot } from './paths';

const STEP = 900_000; // 15 min
const PARIS_OFFSET_MS = 3_600_000; // jours de Paris en hiver ; l'été, l'écart d'une heure ne change pas les conclusions
const MAX_CANDLES = 4000;
const INFO_URL = 'https://api.hyperliquid.xyz/info';

const args = process.argv.slice(2);
const accountId = args.includes('--account') ? args[args.indexOf('--account') + 1] : 'main';
const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const extra = cfg.copy.extraAccounts.find((a) => a.id === accountId);
if (accountId !== 'main' && !extra) {
  console.error(`Compte inconnu : ${accountId}`);
  process.exit(1);
}
const copyCfg = extra ? accountCopyConfig(cfg.copy, extra) : cfg.copy;
const label = extra ? extra.label : `${cfg.copy.startingCapital.toLocaleString('fr-FR').replace(/\s/g, ' ')} $`;
const dbFile = fromRoot(accountId === 'main' ? 'data/copyledger.db' : `data/copy-${accountId}.db`);
if (!existsSync(dbFile)) {
  console.error(`Base introuvable : ${dbFile}`);
  process.exit(1);
}

const db = openDbReadonly(dbFile);
const orders = db.prepare('SELECT time, coin, sz FROM copy_orders ORDER BY time, id').all() as { time: number; coin: string; sz: number }[];
const equity = db.prepare('SELECT time, equity FROM copy_equity ORDER BY time').all() as { time: number; equity: number }[];
if (orders.length === 0 || equity.length < 3) {
  console.error('Pas assez d\'historique (ordres ou équité) pour rejouer ce compte.');
  process.exit(1);
}

const tStart = Math.floor(orders[0].time / STEP) * STEP;
const tEnd = Math.floor(equity[equity.length - 1].time / STEP) * STEP;
const grid: number[] = [];
for (let t = tStart; t <= tEnd; t += STEP) grid.push(t);

async function candles(coin: string): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (let from = tStart - STEP; from < tEnd; from += MAX_CANDLES * STEP) {
    const res = await fetch(INFO_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: from, endTime: Math.min(from + MAX_CANDLES * STEP, tEnd + STEP) } }),
    });
    if (!res.ok) throw new Error(`bougies ${coin} : HTTP ${res.status}`);
    for (const c of (await res.json()) as { t: number; c: string }[]) out.set(c.t, Number(c.c));
    await new Promise((r) => setTimeout(r, 150));
  }
  return out;
}

const coins = [...new Set(orders.map((o) => o.coin))];
const prices: Record<string, number[]> = {};
const failed: string[] = [];
for (const coin of coins) {
  try {
    const m = await candles(coin);
    // la cote d'un pas est la clôture de la bougie qui le précède
    prices[coin] = fillPrices(grid.map((t) => m.get(t - STEP) ?? null));
  } catch (err) {
    failed.push(`${coin} (${(err as Error).message})`);
  }
}
if (failed.length > 0) {
  console.error(`Rejeu impossible : cotes manquantes pour ${failed.join(', ')}`);
  process.exit(1);
}

const input: ReplayInput = {
  grid, orders: orders.filter((o) => prices[o.coin]), prices, startEquity: copyCfg.startingCapital,
  feeRate: copyCfg.feeRate, maxLeverage: copyCfg.maxLeverage,
};

const scenarios: ReplayScenario[] = [
  { name: 'Base reconstruite (positions réelles)' },
  { name: 'Plafond net 3× l\'équité', netCap: 3 },
  { name: 'Plafond net 2× l\'équité', netCap: 2 },
  { name: 'Plafond net 1× l\'équité', netCap: 1 },
  { name: `Part max par crypto ${Math.round(copyCfg.guards.coinShare * 100)} % (réglage actuel)`, coinShare: copyCfg.guards.coinShare },
  { name: 'Part max par crypto 20 %', coinShare: 0.2 },
  { name: 'Part max par crypto 10 %', coinShare: 0.1 },
  { name: 'Net 2× + crypto 20 %', netCap: 2, coinShare: 0.2 },
];

const pct = (x: number, d = 1) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(d).replace('.', ',')} %`;
const money = (x: number) => `${Math.round(x).toLocaleString('fr-FR')} $`;
const runs = scenarios.map((s) => ({ s, run: replayCaps(input, s) }));
const base = runs[0].run;

// Validation : équité réelle aux mêmes instants
const realAt = new Map<number, number>();
for (const e of equity) realAt.set(Math.floor(e.time / STEP) * STEP, e.equity);
const idx = grid.map((t, k) => (realAt.has(t) ? k : -1)).filter((k) => k >= 0);
const sim = idx.map((k) => base.curve[k]);
const real = idx.map((k) => realAt.get(grid[k]) as number);
const levels = correlation(sim, real);
const hourly = correlation(changes(sim, 4), changes(real, 4));

const lines: string[] = [
  `# Rejeu des plafonds d'exposition — compte ${label}`,
  '',
  `Généré le ${new Date().toISOString().slice(0, 16).replace('T', ' ')} (UTC). Période : ${new Date(grid[0]).toISOString().slice(0, 16).replace('T', ' ')} → ${new Date(grid[grid.length - 1]).toISOString().slice(0, 16).replace('T', ' ')} (UTC), pas de 15 min, ${coins.length} cryptos, ${orders.length} ordres.`,
  '',
  '## Validité du rejeu',
  '',
  `- Équité de fin : rejouée ${money(base.curve[base.curve.length - 1])} contre ${money(equity[equity.length - 1].equity)} réelle.`,
  `- Corrélation avec l'équité réelle : ${levels === null ? 'n/a' : levels.toFixed(3).replace('.', ',')} sur les niveaux (flatteuse : même tendance), ` +
    `**${hourly === null ? 'n/a' : hourly.toFixed(2).replace('.', ',')} sur les variations horaires** (la mesure qui compte).`,
  '- L\'écart de fin vient surtout du prix d\'exécution (clôture de la bougie au lieu du prix de remplissage) ; frais et glissement réels sont plus élevés que ceux du rejeu.',
  '',
  '## Exposition nette demandée par les traders (avant tout plafond)',
  '',
  `- Net vendeur sur **${Math.round((base.netShortSteps / Math.max(grid.length - 1, 1)) * 100)} % des pas** ; exposition nette / équité : moyenne ${base.netRatioMean.toFixed(1).replace('.', ',')}×, ` +
    `de ${base.netRatioMin.toFixed(1).replace('.', ',')}× à ${base.netRatioMax.toFixed(1).replace('.', ',')}×.`,
  '- **Si le compte est net vendeur presque tout le temps, un plafond net n\'a fait que retirer des shorts : on ne peut pas dire s\'il aurait coûté autant dans un marché baissier.**',
  '',
  '## Scénarios',
  '',
  '| Règle | Fin | Rendement | Creux max | Pire jour | Frais |',
  '|---|---:|---:|---:|---:|---:|',
];
for (const { s, run } of runs) {
  const st = curveStats(grid, run.curve, PARIS_OFFSET_MS);
  const end = run.curve[run.curve.length - 1];
  lines.push(`| ${s.name} | ${money(end)} | ${pct(end / copyCfg.startingCapital - 1)} | ${pct(st.maxDrawdown).replace(/^\+/, '')} | ${pct(st.worstDay)} | ${money(run.fees)} |`);
}
lines.push('', '## Rendement par jour (Paris)', '', `| Jour | ${runs.map((r) => r.s.name).join(' | ')} |`, `|---|${runs.map(() => '---:').join('|')}|`);
const perDay = runs.map((r) => curveStats(grid, r.run.curve, PARIS_OFFSET_MS).dayReturns);
perDay[0].forEach((d, i) => {
  lines.push(`| ${new Date(d.day * 86_400_000).toISOString().slice(5, 10).split('-').reverse().join('/')} | ${perDay.map((p) => pct(p[i].ret)).join(' | ')} |`);
});
lines.push(
  '', '## Limites', '',
  '- Un seul régime de marché sur la période : ces chiffres ne disent rien de la symétrie d\'un plafond (gains comme pertes) tant que le compte n\'a pas été net acheteur et net vendeur dans des marchés qui montent et qui baissent.',
  '- Rééquilibrage continu à chaque pas de 15 min, sans bande ni minimum d\'ordre de 10 $ ; frais sur le volume échangé, donc des frais fictifs en trop pour les scénarios plafonnés.',
  '- Stop journalier, funding et glissement ignorés ; tailles des traders non réajustées à l\'équité contrefactuelle (effet mesuré : négligeable).',
  '- Le scénario « part par crypto » au réglage actuel est déjà actif en réel : il doit retomber sur la base.',
);
const text = lines.join('\n') + '\n';
const out = fromRoot(`data/replay-plafonds-${accountId}.md`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, text);
console.log(text);
console.log(`Écrit dans ${out}`);
