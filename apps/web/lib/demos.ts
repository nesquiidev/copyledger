import { accountPerformance } from '@copyledger/core/copy';
import { demoSummary, type DemoSummary } from '@copyledger/core/dashboard';
import { getCopyEquity, getCopyOverview } from '@copyledger/core/db';
import { getAccountConfig } from '@/lib/copy-config';
import { getAccountDb, getDb } from '@/lib/db';

export interface DemoView {
  id: string | null;
  label: string;
  badge: string | null;
  startingCapital: number;
  updatedAt: number | null;
  summary: DemoSummary | null;
  /** Pire baisse depuis un sommet, depuis le début (en %), calculée comme dans le dossier de décision. */
  maxDrawdownPct: number;
  spark: { time: number; value: number }[];
}

const WEEK = 7 * 86_400_000;

/** Une entrée par compte de copie affiché sur la page Copie (le principal puis les supplémentaires), en lecture seule. */
export function loadDemos(now: number): DemoView[] {
  return getAccountConfig(null).accounts.map((a) => {
    const { cfg, live: liveMode, testnet } = getAccountConfig(a.id);
    const db = a.id === null ? getDb() : getAccountDb(a.id);
    const o = getCopyOverview(db, { orderLimit: 1, journalLimit: 1, now });
    return {
      id: a.id,
      label: a.label,
      badge: testnet ? 'réseau de test' : liveMode === 'reel' ? 'réel' : liveMode === 'blanc' ? 'à blanc' : null,
      startingCapital: cfg.startingCapital,
      updatedAt: o.live?.time ?? null,
      summary: o.live ? demoSummary(o.live, o.today, cfg.startingCapital, now) : null,
      maxDrawdownPct: accountPerformance({
        startingCapital: cfg.startingCapital, orders: [], funding: 0,
        equity: getCopyEquity(db, 0, Infinity).map((p) => ({ time: p.time, equity: p.value })),
      }).maxDrawdownPct,
      spark: getCopyEquity(db, now - WEEK, 60),
    };
  });
}
