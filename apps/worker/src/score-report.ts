// Rapport de validation du score : nos 10 premiers par score font-ils mieux que les 10 premiers du classement brut ?
// Compare le ROI du compte des traders (mesuré 7 et 14 jours après chaque découverte) selon le groupe auquel ils appartenaient.
// Lancé à la main (`pnpm score:report`) ; lecture seule de la base. Écrit data/score-check.md et l'affiche.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from '@copyledger/core/config';
import { listValidationRows, openDbReadonlyDrizzle, validationMeta } from '@copyledger/core/db';
import { formatValidationReport, validationReport } from '@copyledger/core/scoring';
import { OUTCOME_HORIZONS } from './outcomes';
import { fromRoot } from './paths';

const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const dbFile = fromRoot(process.env.DB_PATH ?? 'data/copyledger.db');
const outFile = fromRoot('data/score-check.md');

let text: string;
try {
  const db = openDbReadonlyDrizzle(dbFile);
  const reports = OUTCOME_HORIZONS.map((h) => validationReport(listValidationRows(db, h), { topN: cfg.copy.traders, horizonDays: h, trials: cfg.validation.trials }));
  text = formatValidationReport(reports, { generatedAt: Date.now(), ...validationMeta(db) });
} catch (err) {
  const msg = (err as Error).message;
  console.error(`Rapport impossible : ${msg}`);
  if (msg.includes('no such table')) {
    console.error('La base n\'a pas encore les tables de validation : le worker les crée à son démarrage.');
  }
  process.exit(1);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, text);
console.log(text);
console.log(`\nÉcrit dans ${outFile}`);
