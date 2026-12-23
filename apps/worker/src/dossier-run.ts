// Dossier de décision : rassemble en un seul rapport ce qu'il faut regarder avant de décider du passage au réel
// (comptes, coûts, trous de service, effet des agents, contrôle placebo, validation du score).
// Lancé à la main (`pnpm dossier:run`) ; lecture seule des bases. Écrit data/dossier-decision.md et l'affiche.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accountCopyConfig, loadConfig } from '@copyledger/core/config';
import { btcPrices, compareToBtc, dailyStopOverrun, DECISION_DATE, formatDossier, formatPlacebo, type DossierInput } from '@copyledger/core/copy';
import {
  collectDossier, collectValidation, CONTROL_ID, getCopyEquity, listCopyOrdersSince, openDbReadonlyDrizzle, validationMeta,
} from '@copyledger/core/db';
import { formatValidationReport } from '@copyledger/core/scoring';
import { accountEnabled } from './live-setup';
import { OUTCOME_HORIZONS } from './outcomes';
import { fromRoot } from './paths';

const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const now = Date.now();
const outFile = fromRoot('data/dossier-decision.md');
const log = (m: string) => console.log(`[${new Date().toISOString()}] dossier : ${m}`);

const sources = [
  { id: CONTROL_ID, label: `${cfg.copy.startingCapital.toLocaleString('fr-FR').replace(/\s/g, ' ')} $`, startingCapital: cfg.copy.startingCapital, feeRate: cfg.copy.feeRate, dailyStopPct: cfg.copy.dailyStopPct, file: fromRoot('data/copyledger.db') },
  ...cfg.copy.extraAccounts.filter(accountEnabled).map((a) => {
    const c = accountCopyConfig(cfg.copy, a);
    return { id: a.id, label: a.label, startingCapital: c.startingCapital, feeRate: c.feeRate, dailyStopPct: c.dailyStopPct, file: fromRoot(`data/copy-${a.id}.db`) };
  }),
].filter((s) => existsSync(s.file)).map((s) => ({ ...s, open: () => openDbReadonlyDrizzle(s.file) }));

const { placebo, ...data } = collectDossier(sources, now, (id, err) => log(`compte ${id} ignoré : ${err.message}`));

const sourceOf = (id: string) => {
  const source = sources.find((s) => s.id === id);
  if (!source) throw new Error(`base du compte ${id} absente`);
  return source;
};
const equityOf = (id: string) => getCopyEquity(sourceOf(id).open(), 0, Infinity).map((p) => ({ time: p.time, equity: p.value }));

let btc: DossierInput['btc'];
try {
  btc = compareToBtc(btcPrices(listCopyOrdersSince(sourceOf(CONTROL_ID).open(), 0)), data.accounts.map((a) => ({
    label: a.label, equity: equityOf(a.id),
  })));
} catch (err) {
  log(`comparaison au BTC ignorée : ${(err as Error).message}`);
}

const stopOverrun: DossierInput['stopOverrun'] = data.accounts.map((a) => {
  try {
    return { label: a.label, result: dailyStopOverrun(equityOf(a.id), sourceOf(a.id).dailyStopPct) };
  } catch (err) {
    log(`dépassement du stop journalier ignoré pour ${a.label} : ${(err as Error).message}`);
    return { label: a.label, result: null };
  }
});

let validation = 'Validation indisponible.';
let scoreConclusive = false;
try {
  const db = openDbReadonlyDrizzle(fromRoot(process.env.DB_PATH ?? 'data/copyledger.db'));
  const v = collectValidation(db, OUTCOME_HORIZONS, { topN: cfg.copy.traders, trials: cfg.validation.trials });
  validation = formatValidationReport(v.reports, { generatedAt: now, ...validationMeta(db) });
  scoreConclusive = v.conclusive;
} catch (err) {
  log(`validation du score ignorée : ${(err as Error).message}`);
}

const text = formatDossier({ ...data, btc, stopOverrun, generatedAt: now, decisionDate: DECISION_DATE, placebo: formatPlacebo(placebo, now), validation, scoreConclusive });
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, text);
console.log(text);
log(`écrit dans ${outFile}`);
