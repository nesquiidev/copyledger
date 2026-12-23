import Link from 'next/link';
import { eventLabel, formatAgo } from '@copyledger/core/dashboard';
import { countAlertedEvents, getLastDiscoveryTime, getTrackedWallets, listAlertedEvents } from '@copyledger/core/db';
import { dec2, formatUsd, shortAddr, signedPct } from '@copyledger/core/format';
import { AutoRefresh } from '@/components/copy/AutoRefresh';
import { DemoCard } from '@/components/home/DemoCard';
import { Badge } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { sideText } from '@/components/ui/Side';
import { Stat } from '@/components/ui/Stat';
import { heads, Table, TD, TDN } from '@/components/ui/Table';
import { getDb } from '@/lib/db';
import { EVENT_TONE } from '@/lib/event-style';
import { loadDemos } from '@/lib/demos';

export const dynamic = 'force-dynamic';

export default function Home() {
  const db = getDb();
  const now = Date.now();
  const wallets = getTrackedWallets(db);
  const ws = wallets.filter((w) => w.mode === 'ws').length;
  const poll = wallets.filter((w) => w.mode === 'poll').length;
  const lastSeen = wallets.reduce<number | null>((m, w) => (w.lastSeenAt !== null && (m === null || w.lastSeenAt > m) ? w.lastSeenAt : m), null);
  const demos = loadDemos(now);
  const since = now - 86_400_000;
  const alerts = countAlertedEvents(db, since);
  const notable = listAlertedEvents(db, since, 10);
  const top = wallets.filter((w) => w.score !== null).sort((a, b) => b.score! - a.score!).slice(0, 5);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {demos.map((d) => <DemoCard key={d.id ?? 'main'} demo={d} />)}
      </div>

      <Panel title="État du service" right={<AutoRefresh updatedAt={lastSeen} />}>
        <div className="grid grid-cols-2 md:grid-cols-4">
          <Stat label="Wallets suivis" value={String(wallets.length)} sub={`${ws} en WebSocket · ${poll} en polling`} />
          <Stat label="Dernier relevé" value={lastSeen === null ? '—' : `il y a ${formatAgo(now, lastSeen)}`} />
          <Stat label="Dernière découverte" value={getLastDiscoveryTime(db) === null ? '—' : `il y a ${formatAgo(now, getLastDiscoveryTime(db))}`} />
          <Stat label="Alertes 24 h" value={String(alerts)} sub={alerts > notable.length ? `les ${notable.length} dernières ci-dessous` : undefined} />
        </div>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-[1.6fr_1fr]">
        <Panel title="Mouvements marquants (24 h)" right={<Link href="/flux" className="text-xs text-zinc-400 hover:text-zinc-200">tout le flux →</Link>}>
          {notable.length === 0 ? <p className="px-4 py-6 text-zinc-500">Aucun mouvement alerté dans les dernières 24 h.</p> : (
            <Table head={heads(['Heure', 'Type', 'Wallet', 'Crypto', 'Sens', 'Taille'], ['Taille'])}>
              {notable.map((e) => (
                <tr key={e.id}>
                  <td className={`${TD} text-zinc-400`}>{new Date(e.time).toLocaleTimeString('fr-FR')}</td>
                  <td className={TD}><Badge tone={EVENT_TONE[e.type]}>{eventLabel(e.type)}</Badge></td>
                  <td className={TD}><Link className="hover:underline" href={`/wallet/${e.address}`}>{shortAddr(e.address)}</Link></td>
                  <td className={TD}>{e.coin ?? '—'}</td>
                  <td className={`${TD} ${sideText(e.side)}`}>{e.side ?? '—'}</td>
                  <td className={TDN}>{e.sizeUsd != null ? formatUsd(e.sizeUsd) : '—'}</td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>

        <Panel title="Top 5 par score" right={<Link href="/wallets" className="text-xs text-zinc-400 hover:text-zinc-200">tous les wallets →</Link>}>
          {top.length === 0 ? <p className="px-4 py-6 text-zinc-500">Aucun trader noté : la première découverte est peut-être en cours.</p> : (
            <Table head={heads(['#', 'Wallet', 'Score', 'ROI 30 j'], ['Score', 'ROI 30 j'])}>
              {top.map((w) => (
                <tr key={w.address}>
                  <td className={TD}>{w.rank ?? '—'}</td>
                  <td className={TD}><Link className="hover:underline" href={`/wallet/${w.address}`}>{shortAddr(w.address)}</Link></td>
                  <td className={TDN}>{dec2(w.score!)}</td>
                  <td className={TDN}>{w.metrics ? signedPct(w.metrics.roi30d) : '—'}</td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>
      </div>
    </div>
  );
}
