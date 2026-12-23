// apps/web/components/copy/WatchPanel.tsx
'use client';

import {
  WATCH_SETTING_LABEL, formatWatchChange, formatWatchValue, watchCancellable,
  type WatchOverride, type WatchRow, type WatchSetting, type WatchStatus, type WatchSummary, type WatchVerdict,
} from '@copyledger/core/copy';
import { formatMoney, formatSignedMoney, shortAddr } from '@copyledger/core/format';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { WORKER_URL } from '@/lib/config';

export interface WatchView {
  mode: 'observation' | 'actif';
  accountId: string | null;
  now: number;
  summary: WatchSummary;
  rows: WatchRow[];
  overrides: WatchOverride[];
}

const th = 'px-3 py-2 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-500';
const td = 'px-3 py-2 text-left align-top tabular-nums';
const tone = (v: number) => (v >= 0 ? 'text-emerald-400' : 'text-red-400');
const clock = (t: number) => new Date(t).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const STATUS_LABEL: Record<WatchStatus, string> = {
  'observée': 'observée — aurait été appliquée', 'appliquée': 'appliquée', 'refusée': 'refusée', 'annulée': 'annulée',
  'expirée': 'expirée', 'hors bornes': 'hors bornes',
};
const VERDICT_LABEL: Record<WatchVerdict, string> = { valider: 'validée', refuser: 'refusée' };
const statusTone = (s: WatchStatus) =>
  s === 'appliquée' ? 'text-emerald-400' : s === 'observée' ? 'text-sky-400' : s === 'refusée' || s === 'hors bornes' ? 'text-zinc-500' : 'text-amber-400';

function CancelButton({ accountId, id }: { accountId: string | null; id: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <span>
      <button
        disabled={busy}
        className="rounded px-2 py-0.5 text-xs hover:bg-zinc-800 disabled:opacity-50"
        onClick={async () => {
          setBusy(true);
          const res = await fetch(`${WORKER_URL}/copy/watch/cancel`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: accountId, id }),
          }).catch(() => null);
          setBusy(false);
          if (!res) return setError('worker injoignable');
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            return setError(body?.error ?? `échec : HTTP ${res.status}`);
          }
          setError('');
          router.refresh();
        }}
      >
        annuler
      </button>
      {error && <span className="ml-2 text-xs text-red-400">{error}</span>}
    </span>
  );
}

export function WatchPanel({ watch }: { watch: WatchView }) {
  const s = watch.summary;
  const b = s.h24;
  const mode = watch.mode === 'actif' ? 'actif (les propositions validées s\'appliquent)' : 'observation (rien n\'est appliqué)';
  // Un réglage n'est « en vigueur » qu'en mode actif et tant que sa surcharge n'est pas échue.
  const live = watch.overrides.filter((o) => o.expiresAt > watch.now);
  const activeIds = new Set(live.map((o) => o.proposalId));
  const cancellable = (r: WatchRow) => watchCancellable(r, activeIds, watch.now);
  return (
    <div className="border-b border-zinc-900">
      <div className="flex flex-wrap gap-x-6 gap-y-1 px-4 py-2.5 text-[11.5px] text-zinc-400">
        <span className="font-semibold text-zinc-200">Veille</span>
        <span>Mode <span className="text-zinc-100">{mode}</span></span>
        <span>{s.count24h} propositions sur 24 h · {s.failures24h} sans verdict d'Opus</span>
        <span>Opus, depuis le début : {s.byVerdict.valider} validées · {s.byVerdict.refuser} refusées</span>
        <span>Bilan des mises de côté à 24 h : {b.n === 0 ? '—' : (
          <><span className={tone(b.net)}>{formatSignedMoney(b.net)}</span>{' '}
            <span className="text-zinc-500">(évité {formatMoney(b.avoided)}, manqué {formatMoney(b.missed)}, {b.n})</span></>
        )}</span>
        {watch.mode === 'actif' && live.length > 0 && (
          <span>Réglages en vigueur : {live.map((o) => `${WATCH_SETTING_LABEL[o.setting]} : ${formatWatchValue(o.setting, o.value)}`).join(' · ')}</span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead><tr>{['Heure', 'Proposition', 'Raison', 'Verdict d\'Opus', 'État', 'Mesure à 24 h', ''].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
          <tbody>
            {watch.rows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-6 text-center text-zinc-500">
                Aucune proposition pour l'instant : la veille examine les traders toutes les 15 minutes et les réglages une fois par nuit.
              </td></tr>
            )}
            {watch.rows.map((r) => (
              <tr key={r.id} className="border-t border-zinc-900">
                <td className={`${td} text-zinc-400`}>{clock(r.time)}</td>
                <td className={td}>
                  {r.kind === 'wallet' ? `mettre ${shortAddr(r.target)} de côté` : formatWatchChange(r.target as WatchSetting, r.valueBefore, r.valueProposed)}
                </td>
                <td className="min-w-60 px-3 py-2 text-left text-zinc-300">{r.reason}</td>
                <td className="min-w-60 px-3 py-2 text-left text-zinc-300">
                  {r.verdict ? `${VERDICT_LABEL[r.verdict]} — ${r.verdictReason ?? ''}` : (r.failure ?? '—')}
                  {r.verdict && r.status === 'hors bornes' && r.failure ? ` — ${r.failure}` : ''}
                </td>
                <td className={`${td} ${statusTone(r.status)}`}>{STATUS_LABEL[r.status]}</td>
                <td className={`${td} ${r.result24h === null ? 'text-zinc-500' : tone(-r.result24h)}`}>
                  {r.kind === 'reglage' ? 'non mesurable' : r.result24h === null ? (r.measure === 'non mesurable' ? 'non mesurable' : '—') : formatSignedMoney(-r.result24h)}
                </td>
                <td className={td}>{cancellable(r) && <CancelButton accountId={watch.accountId} id={r.id} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
