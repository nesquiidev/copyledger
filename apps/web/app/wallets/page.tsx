import Link from 'next/link';
import { copiedAddresses } from '@copyledger/core/dashboard';
import { getCopyOverview, getWallets } from '@copyledger/core/db';
import { dec1, dec2, formatUsd, pct, shortAddr, signedPct } from '@copyledger/core/format';
import type { MetricKey, WalletRow } from '@copyledger/core/types';
import { AddWallet } from '@/components/AddWallet';
import { PinButton } from '@/components/PinButton';
import { RescoreButton } from '@/components/RescoreButton';
import { Badge } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { Table, TD, TDN, TH, THN } from '@/components/ui/Table';
import { STALE_AFTER_MS } from '@/lib/config';
import { getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

const COLS: { key: MetricKey; label: string; fmt: (v: number) => string }[] = [
  { key: 'winRate', label: 'Réussite', fmt: pct },
  { key: 'profitFactor', label: 'PF', fmt: dec1 },
  { key: 'roi30d', label: 'ROI 30 j', fmt: signedPct },
  { key: 'roiAllTime', label: 'ROI total', fmt: signedPct },
  { key: 'maxDrawdown', label: 'Drawdown', fmt: pct },
  { key: 'tradeCount', label: 'Trades', fmt: (v) => String(v) },
  { key: 'avgHoldMinutes', label: 'Durée moy.', fmt: (v) => (v >= 60 ? `${dec1(v / 60)} h` : `${Math.round(v)} min`) },
  { key: 'accountValue', label: 'Compte', fmt: formatUsd },
  { key: 'avgLeverage', label: 'Levier', fmt: (v) => `${dec1(v)}×` },
];

function sortRows(rows: WalletRow[], sort: string | undefined): WalletRow[] {
  if (!sort || sort === 'rank') return rows;
  if (sort === 'score') return [...rows].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  if (!COLS.some((c) => c.key === sort)) return rows;
  const key = sort as MetricKey;
  return [...rows].sort((a, b) => (b.metrics?.[key] ?? -Infinity) - (a.metrics?.[key] ?? -Infinity));
}

export default async function WalletsPage({ searchParams }: { searchParams: Promise<{ sort?: string }> }) {
  const { sort } = await searchParams;
  const db = getDb();
  const now = Date.now();
  const rows = sortRows(getWallets(db).filter((w) => w.tracked || w.pinned), sort);
  const copied = copiedAddresses(getCopyOverview(db, { orderLimit: 1, journalLimit: 1, now }).live);
  const th = (key: string, label: string, cls = THN) => (
    <th key={key} className={cls}>
      <Link className={sort === key ? 'text-emerald-400' : 'hover:text-zinc-200'} href={`/wallets?sort=${key}`}>{label}</Link>
    </th>
  );

  return (
    <div className="space-y-4">
      <Panel title={`Wallets suivis (${rows.length})`} right={<RescoreButton />}>
        <div className="border-b border-zinc-800 px-4 py-3"><AddWallet /></div>
        <Table head={<>
          {th('rank', '#', TH)}<th className={TH}>Wallet</th><th className={TH}>Mode</th><th className={TH}>Copie</th>{th('score', 'Score')}
          {COLS.map((c) => th(c.key, c.label))}
          <th className={THN}>Vu</th><th className={TH}></th>
        </>}>
          {rows.map((w) => {
            const stale = w.tracked && (w.lastSeenAt == null || now - w.lastSeenAt > STALE_AFTER_MS);
            return (
              <tr key={w.address}>
                <td className={TD}>{w.rank ?? '—'}</td>
                <td className={TD}><Link className="hover:underline" href={`/wallet/${w.address}`}>{shortAddr(w.address)}</Link></td>
                <td className={TD}>{w.mode === 'ws' ? <Badge tone="sky">⚡ WS</Badge> : w.mode === 'poll' ? <Badge>polling</Badge> : <Badge tone="amber">non suivi</Badge>}</td>
                <td className={TD}>{copied.has(w.address) ? <Badge tone="green">copié</Badge> : ''}</td>
                <td className={TDN}>{w.score != null ? dec2(w.score) : '—'}</td>
                {COLS.map((c) => <td key={c.key} className={TDN}>{w.metrics ? c.fmt(w.metrics[c.key]) : '—'}</td>)}
                <td className={`${TDN} ${stale ? 'text-amber-400' : 'text-zinc-400'}`}>
                  {w.lastSeenAt ? `${Math.round((now - w.lastSeenAt) / 1000)} s` : 'jamais'}
                </td>
                <td className={TD}><PinButton address={w.address} pinned={w.pinned} /></td>
              </tr>
            );
          })}
        </Table>
        {rows.length === 0 && <p className="px-4 py-6 text-zinc-500">Aucun wallet suivi : la première découverte est peut-être en cours.</p>}
      </Panel>
    </div>
  );
}
