// Contrôle placebo de l'effet des agents : les vetos du superviseur font-ils mieux que des réductions de même taille tirées au hasard ?
// Lancé à la main (`pnpm placebo:run`) ou par la tâche planifiée (deploy/macos/install-placebo.sh). Lecture seule des bases.
// Écrit data/placebo-agents.md. Prévient (Telegram et ntfy) une seule fois par compte, quand le contrôle devient concluant.
// Options : --no-notify (pas de Telegram ni ntfy).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accountCopyConfig, loadConfig } from '@copyledger/core/config';
import { formatPlacebo, placeboCheck, placeboToNotify, type PlaceboResult } from '@copyledger/core/copy';
import { listAdviceBetween, listWatchBetween, openDbReadonlyDrizzle } from '@copyledger/core/db';
import { sendersFromEnv } from './alerts';
import { accountEnabled } from './live-setup';
import { fromRoot, loadRootEnv } from './paths';

const log = (m: string) => console.log(`[${new Date().toISOString()}] placebo : ${m}`);
const args = new Set(process.argv.slice(2));
loadRootEnv();
const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const now = Date.now();
const outFile = fromRoot('data/placebo-agents.md');
const statePath = fromRoot('data/placebo-state.json');

const sources = [
  { id: 'main', label: `${cfg.copy.startingCapital.toLocaleString('fr-FR').replace(/\s/g, ' ')} $`, feeRate: cfg.copy.feeRate, file: fromRoot('data/copyledger.db') },
  ...cfg.copy.extraAccounts.filter(accountEnabled).map((a) => ({
    id: a.id, label: a.label, feeRate: accountCopyConfig(cfg.copy, a).feeRate, file: fromRoot(`data/copy-${a.id}.db`),
  })),
].filter((s) => existsSync(s.file));

const results: { id: string; label: string; result: PlaceboResult }[] = [];
for (const s of sources) {
  try {
    const db = openDbReadonlyDrizzle(s.file);
    results.push({ id: s.id, label: s.label, result: placeboCheck(listAdviceBetween(db, 0, now + 1), listWatchBetween(db, 0, now + 1), s.feeRate) });
  } catch (err) {
    log(`compte ${s.id} ignoré : ${(err as Error).message}`);
  }
}

const text = formatPlacebo(results, now);
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, text);
log(`rapport : ${outFile}`);

// --- Prévenir une seule fois par compte, dès que le contrôle conclut ----------------
// L'état ne retient que les comptes réellement prévenus : une exécution `--no-notify`, ou un envoi qui échoue partout,
// ne consomme pas l'alerte, qui repartira à l'exécution suivante.
let notified: Record<string, string> = {};
try {
  notified = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, string>;
} catch {
  // première exécution
}
const fresh = placeboToNotify(notified, results);

if (fresh.length > 0 && !args.has('--no-notify')) {
  const lines = fresh.map((r) => `• ${r.label} : ${r.result.verdict === 'au-dessus-du-hasard'
    ? 'les vetos du superviseur font mieux que le hasard'
    : 'les vetos ne se distinguent pas du hasard'} (${r.result.vetos} vetos)`);
  lines.push('Rapport complet : data/placebo-agents.md');
  let sent = false;
  for (const s of sendersFromEnv(process.env, log)) {
    try {
      await s.send({ title: '🧪 Contrôle placebo des agents : résultat', body: lines.join('\n'), priority: 'default' });
      sent = true;
    } catch (err) {
      log(`${s.name} : échec de l'envoi (${(err as Error).message})`);
    }
  }
  if (sent) {
    for (const r of fresh) notified[r.id] = r.result.verdict;
    writeFileSync(statePath, JSON.stringify(notified));
  }
}
console.log(text);
process.exit(0);
