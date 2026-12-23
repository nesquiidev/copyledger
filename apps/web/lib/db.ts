import path from 'node:path';
import { openDb, type Db } from '@copyledger/core/db';

const repoRoot = path.resolve(process.cwd(), '../..');
let db: Db | undefined;

export function getDb(): Db {
  db ??= openDb(path.resolve(/* turbopackIgnore: true */ repoRoot, process.env.DB_PATH ?? 'data/copyledger.db'));
  return db;
}

const accountDbs = new Map<string, Db>();

/** Base d'un compte de copie supplémentaire. L'id doit venir de la config (extraAccounts), jamais d'une saisie brute. */
export function getAccountDb(id: string): Db {
  let d = accountDbs.get(id);
  if (!d) {
    d = openDb(path.resolve(repoRoot, `data/copy-${id}.db`));
    accountDbs.set(id, d);
  }
  return d;
}
