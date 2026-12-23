import { notFound } from 'next/navigation';
import { traderCopyShare } from '@copyledger/core/dashboard';
import { getCopyOverview, getPositions, getScoreHistory, getWallet, listRecentEvents } from '@copyledger/core/db';
import { dec1, dec2, formatPrice, formatSignedUsd, formatUsd, pct, signedPct } from '@copyledger/core/format';
import { InfoClient, RateLimiter } from '@copyledger/core/hyperliquid';
import type { HistoryPoint } from '@copyledger/core/types';
import { TimeChart } from '@/components/Charts';
import { LiveFeed } from '@/components/LiveFeed';
import { PinButton } from '@/components/PinButton';
import { Badge } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { sideText } from '@/components/ui/Side';
import { Stat, tone } from '@/components/ui/Stat';
import { heads, Table, TD, TDN } from '@/components/ui/Table';
import { STALE_AFTER_MS } from '@/lib/config';
import { getAccountConfig } from '@/lib/copy-config';
import { getAccountDb, getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

const client = new InfoClient({ limiter: new RateLimiter({ weightPerMinute: 120 }) });

const CACHE_TTL_MS = 60_000;
const TIMEOUT_MS = 5_000;
const CACHE_MAX_ENTRIES = 200;
const historyCache = new Map<string, { at: number; data: HistoryPoint[] }>();

/** Ajoute en fin de Map (ordre d'insertion) et retire les plus anciennes au-delà de la limite. */
function remember(address: string, data: HistoryPoint[]): void {
  historyCache.delete(address);
  historyCache.set(address, { at: Date.now(), data });
  while (historyCache.size > CACHE_MAX_ENTRIES) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    historyCache.delete(oldest);
  }
}

async function accountHistory(address: string): Promise<HistoryPoint[] | null> {
  const hit = historyCache.get(address);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
  try {
    const data = await Promise.race([
      client.portfolio(address, 'high').then((p) => p.accountValue),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)),
    ]);
    remember(address, data);
    return data;
  } catch {
    return null;
  }
}

export default async function WalletPage({ params }: { params: Promise<{ address: string }> }) {
  const address = (await params).address.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) notFound();
  const db = getDb();
  const now = Date.now();
  const wallet = getWallet(db, address);
  const positions = getPositions(db, address);
  const events = listRecentEvents(db, 100, address);
  const scores = getScoreHistory(db, address).map((s) => ({ time: s.time, value: s.score }));
  const accountOrNull = await accountHistory(address);
  const account = accountOrNull ?? [];
  const stale = wallet?.tracked && (wallet.lastSeenAt == null || now - wallet.lastSeenAt > STALE_AFTER_MS);
  const m = wallet?.metrics;
  const shares = getAccountConfig(null).accounts.map((a) => {
    const live = getCopyOverview(a.id === null ? db : getAccountDb(a.id), { orderLimit: 1, journalLimit: 1, now }).live;
    return { id: a.id, label: a.label, share: traderCopyShare(live, address) };
  });
  const inCopy = shares.filter((s) => s.share !== null);

  return (
    <div className="space-y-4">
      {stale && (
        <div className="rounded-lg bg-amber-900/40 px-4 py-2 text-sm text-amber-300">
          Données périmées : dernière mise à jour il y a plus de 60 s.
        </div>
      )}
      <Panel
        title={<span className="font-mono">{address}</span>}
        right={<>
          {wallet?.mode && <Badge tone={wallet.mode === 'ws' ? 'sky' : 'zinc'}>{wallet.mode === 'ws' ? '⚡ WebSocket' : 'polling'}</Badge>}
          {inCopy.length > 0 && <Badge tone="green">dans la copie</Badge>}
          <PinButton address={address} pinned={wallet?.pinned ?? false} />
          <a className="text-xs text-sky-400 hover:underline" href={`https://app.hyperliquid.xyz/explorer/address/${address}`} target="_blank" rel="noreferrer">explorer ↗</a>
        </>}
      >
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Rang" value={wallet?.rank != null ? `#${wallet.rank}` : 'non classé'} />
          <Stat label="Score" value={wallet?.score != null ? dec2(wallet.score) : '—'} />
          <Stat label="ROI 30 j" value={m ? signedPct(m.roi30d) : '—'} valueClass={m ? tone(m.roi30d) : 'text-zinc-500'} sub={m ? `total ${signedPct(m.roiAllTime)}` : undefined} />
          <Stat label="Drawdown" value={m ? pct(m.maxDrawdown) : '—'} sub={m ? `${m.tradeCount} trades · réussite ${pct(m.winRate)}` : undefined} />
          <Stat label="Levier moyen" value={m ? `${dec1(m.avgLeverage)}×` : '—'} sub={m ? `PF ${dec1(m.profitFactor)}` : undefined} />
          <Stat label="Compte" value={m ? formatUsd(m.accountValue) : '—'} />
        </div>
      </Panel>

      <Panel title="Part dans la copie">
        {inCopy.length === 0 ? <p className="px-4 py-6 text-zinc-500">Ce trader n'est pas dans la copie.</p> : (
          <Table head={heads(['Compte', 'Rang', 'Exposition apportée', 'Cryptos principales', 'État'], ['Exposition apportée'])}>
            {inCopy.map(({ id, label, share }) => (
              <tr key={id ?? 'main'}>
                <td className={TD}>{label}</td>
                <td className={TD}>#{share!.rank}</td>
                <td className={TDN}>{formatUsd(share!.exposure)}</td>
                <td className={TD}>{share!.coins.slice(0, 3).map((c) => `${c.coin} ${pct(c.share)}`).join(' · ') || '—'}</td>
                <td className={TD}>{share!.sidelined ? <Badge tone="amber">mis de côté : {share!.sidelined}</Badge> : <Badge tone="green">copié</Badge>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <Panel title="Positions ouvertes">
        {positions.length === 0 ? <p className="px-4 py-6 text-zinc-500">Aucune position.</p> : (
          <Table head={heads(['Crypto', 'Sens', 'Valeur', 'Levier', 'Entrée', 'PnL latent', 'Liquidation'], ['Valeur', 'Levier', 'Entrée', 'PnL latent', 'Liquidation'])}>
            {positions.map((p) => (
              <tr key={p.coin}>
                <td className={TD}>{p.coin}</td>
                <td className={`${TD} ${sideText(p.szi > 0 ? 'LONG' : 'SHORT')}`}>{p.szi > 0 ? 'LONG' : 'SHORT'}</td>
                <td className={TDN}>{formatUsd(p.positionValue)}</td>
                <td className={TDN}>{p.leverage}×</td>
                <td className={TDN}>{formatPrice(p.entryPx)}</td>
                <td className={`${TDN} ${tone(p.unrealizedPnl)}`}>{formatSignedUsd(p.unrealizedPnl)}</td>
                <td className={TDN}>{p.liquidationPx != null ? formatPrice(p.liquidationPx) : '—'}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="Valeur du compte (perp)">
          <div className="p-4">
            {accountOrNull === null
              ? <p className="text-sm text-zinc-500">Historique du compte indisponible (API Hyperliquid).</p>
              : <TimeChart data={account} label="" kind="usd" />}
          </div>
        </Panel>
        <Panel title="Évolution du score">
          <div className="p-4"><TimeChart data={scores} label="" kind="score" /></div>
        </Panel>
      </div>

      <LiveFeed initial={events} live={false} title="Historique des mouvements" />
    </div>
  );
}
