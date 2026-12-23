// Ce que le service de copie prête à ses modules (sorties douces, mises de côté, compte réel).
import type { CopyConfig } from '@copyledger/core/config';
import type { JournalKind } from '@copyledger/core/copy';
import { getCopyMeta, type Db } from '@copyledger/core/db';
import type { Alert } from './alerts';

export interface CopyContext {
  /** Base du compte (tables `copy_*`). */
  store: Db;
  cfg: CopyConfig;
  now: () => number;
  log: (m: string) => void;
  journal: (kind: JournalKind, message: string) => void;
  /** Une ligne au journal par heure au plus, par clé. */
  journalHourly: (key: string, kind: JournalKind, message: string) => void;
  notify: (a: Alert) => void;
}

/** Valeur JSON de la table meta ; `nested` : clé qui doit contenir un objet, sinon on retombe sur `fallback`. */
export function readMeta<T extends object>(db: Db, key: string, fallback: T, nested: keyof T & string): T {
  const raw = getCopyMeta(db, key);
  if (raw === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
    return isObject(parsed) && isObject(parsed[nested]) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}
