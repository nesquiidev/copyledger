'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { eventLabel } from '@copyledger/core/dashboard';
import { formatSignedUsd, formatUsd, shortAddr } from '@copyledger/core/format';
import type { EventType, StoredEvent, StreamMessage } from '@copyledger/core/types';
import { Badge } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { sideText } from '@/components/ui/Side';
import { heads, Table, TD, TDN } from '@/components/ui/Table';
import { EVENT_TONE } from '@/lib/event-style';
import { WORKER_URL } from '@/lib/config';

const TYPES = Object.keys(EVENT_TONE) as EventType[];
const field = 'rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 placeholder:text-zinc-600';

/** live = abonnement SSE + filtres + pause ; false = liste figée (fiche wallet). */
export function LiveFeed({ initial, live = true, title }: { initial: StoredEvent[]; live?: boolean; title?: string }) {
  const [events, setEvents] = useState(initial);
  const [connected, setConnected] = useState(false);
  const [wallet, setWallet] = useState('');
  const [coin, setCoin] = useState('');
  const [type, setType] = useState<EventType | ''>('');
  const [paused, setPaused] = useState(false);
  const [queued, setQueued] = useState<StoredEvent[]>([]);
  const pausedRef = useRef(false);

  useEffect(() => {
    if (!live) return;
    const es = new EventSource(`${WORKER_URL}/events`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      const msg = JSON.parse(m.data) as StreamMessage;
      if (msg.kind !== 'event') return;
      if (pausedRef.current) setQueued((q) => [msg.event, ...q]);
      else setEvents((prev) => [msg.event, ...prev].slice(0, 500));
    };
    return () => es.close();
  }, [live]);

  function togglePause() {
    if (paused) {
      setEvents((prev) => [...queued, ...prev].slice(0, 500));
      setQueued([]);
    }
    pausedRef.current = !paused;
    setPaused(!paused);
  }

  const shown = useMemo(() => events.filter((e) =>
    (!wallet || e.address.includes(wallet.toLowerCase())) &&
    (!coin || (e.coin ?? '').toUpperCase() === coin.toUpperCase()) &&
    (!type || e.type === type)), [events, wallet, coin, type]);

  const toolbar = live && (
    <>
      <span className={`flex items-center gap-2 text-xs ${connected ? 'text-emerald-400' : 'text-red-400'}`}>
        <span className="h-2 w-2 rounded-full bg-current" />{connected ? 'en direct' : 'worker injoignable'}
      </span>
      <input className={field} placeholder="wallet" value={wallet} onChange={(e) => setWallet(e.target.value)} />
      <input className={`${field} w-24`} placeholder="crypto" value={coin} onChange={(e) => setCoin(e.target.value)} />
      <select className={field} value={type} onChange={(e) => setType(e.target.value as EventType | '')}>
        <option value="">tous les types</option>
        {TYPES.map((t) => <option key={t} value={t}>{eventLabel(t)}</option>)}
      </select>
      <button className={`${field} hover:bg-zinc-800`} onClick={togglePause}>
        {paused ? `reprendre${queued.length > 0 ? ` (${queued.length} en attente)` : ''}` : 'pause'}
      </button>
    </>
  );

  return (
    <Panel title={title} right={toolbar || undefined}>
      <Table head={heads(['Heure', 'Type', 'Wallet', 'Crypto', 'Sens', 'Taille', 'Levier', 'PnL', 'Alerte'], ['Taille', 'Levier', 'PnL'])}>
        {shown.map((e) => (
          <tr key={e.id}>
            <td className={`${TD} text-zinc-400`}>{new Date(e.time).toLocaleString('fr-FR')}</td>
            <td className={TD}><Badge tone={EVENT_TONE[e.type]}>{eventLabel(e.type)}</Badge></td>
            <td className={TD}><Link className="hover:underline" href={`/wallet/${e.address}`}>{shortAddr(e.address)}</Link></td>
            <td className={TD}>{e.coin ?? '—'}</td>
            <td className={`${TD} ${sideText(e.side)}`}>{e.side ?? '—'}</td>
            <td className={TDN}>{e.sizeUsd != null ? formatUsd(e.sizeUsd) : '—'}</td>
            <td className={TDN}>{e.leverage != null ? `${e.leverage}×` : '—'}</td>
            <td className={`${TDN} ${e.pnl != null ? (e.pnl >= 0 ? 'text-emerald-400' : 'text-red-400') : ''}`}>{e.pnl != null ? formatSignedUsd(e.pnl) : '—'}</td>
            <td className={TD}>{e.alerted ? '🔔' : ''}</td>
          </tr>
        ))}
      </Table>
      {shown.length === 0 && <p className="px-4 py-6 text-zinc-500">Aucun événement.</p>}
    </Panel>
  );
}
