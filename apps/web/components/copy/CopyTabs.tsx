'use client';

import type { CopyOrderRow } from '@copyledger/core/db';
import { orderResult, type AdviceDecision, type AdviceRow, type AdviceSummary, type EffectSummary, type EffectView, type JournalEntry, type LivePosition, type LiveSnapshot, type VetoBalance } from '@copyledger/core/copy';
import { groupPositions, SMALL_POSITION_SHARE, splitContributors } from '@copyledger/core/dashboard';
import { dec1, formatMoney, formatPrice, formatSignedMoney, shortAddr } from '@copyledger/core/format';
import Link from 'next/link';
import { useState } from 'react';
import { SideBadge, sideText } from '@/components/ui/Side';
import { WatchPanel, type WatchView } from './WatchPanel';

const tone = (v: number) => (v >= 0 ? 'text-emerald-400' : 'text-red-400');
const time = (t: number) => new Date(t).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
const qty = (n: number) => String(Number(Math.abs(n).toPrecision(6))).replace('.', ',');
const pct = (x: number) => `${Math.round(x * 100)} %`;
const dollars = (n: number) => `${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(n)} $`;

function Trader({ address, rank }: { address: string; rank: number | null }) {
  return <Link href={`/wallet/${address}`} className="hover:text-zinc-100 hover:underline">{rank != null ? `#${rank} ` : ''}{shortAddr(address)}</Link>;
}

const th = 'px-3 py-2 text-right text-[11px] font-medium text-zinc-500 first:text-left';
const td = 'whitespace-nowrap px-3 py-2 text-right first:text-left';

/** Une position et, dessous, les traders qui la portent : les trois premiers, le reste au clic. */
function PositionRows({ p }: { p: LivePosition }) {
  const [open, setOpen] = useState(false);
  const { top, others, negligible } = splitContributors(p.contributors);
  const shown = open ? [...top, ...others] : top;
  return (
    <>
      <tr className="border-t border-zinc-900">
        <td className={td}><span className="font-semibold text-zinc-50">{p.coin}</span><SideBadge szi={p.szi} /></td>
        <td className={td}>{qty(p.szi)}</td>
        <td className={td}>{formatMoney(p.value)}</td>
        <td className={td}>{formatPrice(p.entryPx)}</td>
        <td className={td}>{formatPrice(p.markPx)}</td>
        <td className={`${td} text-amber-400`}>{p.liquidationPx ? formatPrice(p.liquidationPx) : '—'}</td>
        <td className={`${td} ${tone(p.funding)}`}>{formatSignedMoney(p.funding)}</td>
        <td className={`${td} font-medium ${tone(p.unrealizedPnl)}`}>{formatSignedMoney(p.unrealizedPnl)}</td>
      </tr>
      {shown.length > 0 && (
        <tr className="text-[11.5px] text-zinc-400">
          <td colSpan={8} className="px-3 pb-2 pl-6">
            ↳ {shown.map((c, i) => (
              <span key={c.address}>{i > 0 && ' · '}<Trader address={c.address} rank={c.rank} /> {pct(c.share)}</span>
            ))}
            {open && negligible > 0 && <span className="text-zinc-500"> · {negligible} à moins de 0,5 %</span>}
            {others.length > 0 && (
              <button aria-expanded={open} onClick={() => setOpen(!open)} className="ml-2 text-zinc-500 hover:text-zinc-200 hover:underline">
                {open ? 'réduire' : `+${others.length} autre${others.length > 1 ? 's' : ''}`}
              </button>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

export interface AdviceView {
  mode: 'observation' | 'actif' | 'off';
  shownMode: 'observation' | 'actif'; // mode dont on montre les avis et le bilan (observation si l'agent est coupé)
  summary: AdviceSummary;
  rows: AdviceRow[];
  feeRate: number;
  minOrderUsd: number; // seuil d'augmentation au-delà duquel l'agent est consulté
}

const decisionTone = (d: AdviceDecision | null) =>
  d === 'copier' ? 'text-emerald-400' : d === 'réduire' ? 'text-amber-400' : d === 'ignorer' ? 'text-red-400' : 'text-zinc-500';

function Balance({ label, b }: { label: string; b: VetoBalance }) {
  return (
    <span>{label} : {b.n === 0 ? '—' : (
      <><span className={tone(b.net)}>{formatSignedMoney(b.net)}</span>{' '}
        <span className="text-zinc-500">(évité {formatMoney(b.avoided)}, manqué {formatMoney(b.missed)}, {b.n} {b.n > 1 ? 'vetos' : 'veto'})</span></>
    )}</span>
  );
}

function AgentSummary({ advice }: { advice: AdviceView }) {
  const s = advice.summary;
  const mode = { observation: 'observation (avis sans effet)', actif: 'actif (les vetos s\'appliquent)', off: 'coupé' }[advice.mode];
  return (
    <div className="flex flex-wrap gap-x-6 gap-y-1 border-b border-zinc-900 px-4 py-2.5 text-[11.5px] text-zinc-400">
      <span>Mode <span className="text-zinc-100">{mode}</span></span>
      <span>Avis en mode <span className="text-zinc-100">{advice.shownMode}</span></span>
      <span>{s.count24h} appels sur 24 h · {s.failures24h} échecs · {s.avgDurationMs === null ? '—' : `${dec1(s.avgDurationMs / 1000)} s`} par avis</span>
      <span>{s.byDecision.copier} copier · {s.byDecision['réduire']} réduire · {s.byDecision.ignorer} ignorer</span>
      <Balance label="Bilan des vetos à 1 h" b={s.h1} />
      <Balance label="à 24 h" b={s.h24} />
    </div>
  );
}

export interface EffectPanelView {
  summary: Omit<EffectSummary, 'events'>;
  view: EffectView;
}

function EffectPanel({ effect }: { effect: EffectPanelView }) {
  const { summary: s, view } = effect;
  return (
    <div className="border-b border-zinc-900 px-4 py-3 text-[11.5px] text-zinc-400">
      <p className="text-[10px] uppercase tracking-wider text-zinc-500">
        Effet des agents (mesuré à 24 h) · positif : les agents auraient évité cette perte
      </p>
      {s.measured === 0 ? (
        <p className="mt-1">Aucun événement mesuré pour l'instant (mesure à 24 h) : {s.pending} en attente.</p>
      ) : (
        <p className="mt-1">
          <span className={`text-[17px] font-semibold tabular-nums ${tone(s.net)}`}>{formatSignedMoney(s.net)}</span>
          {view.netPct !== null && (
            <span className={`ml-2 tabular-nums ${tone(s.net)}`}>{s.net >= 0 ? '+' : ''}{dec1(view.netPct * 100)} % du capital de départ</span>
          )}
        </p>
      )}
      <p className="mt-1 tabular-nums">
        Superviseur <span className={tone(s.byAgent.superviseur.net)}>{formatSignedMoney(s.byAgent.superviseur.net)}</span> ({s.byAgent.superviseur.n})
        {' · '}Veille <span className={tone(s.byAgent.veille.net)}>{formatSignedMoney(s.byAgent.veille.net)}</span> ({s.byAgent.veille.n})
        {' · '}{s.measured} mesurés, {s.pending} en attente, {s.unmeasurable} non mesurables
      </p>
      <ul className="mt-1 list-disc pl-4 text-zinc-500">
        {view.warnings.map((w) => <li key={w}>{w}</li>)}
      </ul>
    </div>
  );
}

function Result({ v }: { v: number | null }) {
  return <td className={`${td} ${v === null ? 'text-zinc-500' : tone(v)}`}>{v === null ? '—' : formatSignedMoney(v)}</td>;
}

export function CopyTabs({ live, orders, journal, advice, watch, effect }: {
  live: LiveSnapshot | null; orders: CopyOrderRow[]; journal: JournalEntry[]; advice?: AdviceView; watch?: WatchView; effect?: EffectPanelView;
}) {
  const [tab, setTab] = useState<'trade' | 'historique' | 'traders' | 'journal' | 'agent'>('trade');
  const [showSmall, setShowSmall] = useState(false);
  const positions = live?.positions ?? [];
  const grouped = groupPositions(positions);
  const traders = [...(live?.traders ?? [])].sort((a, b) => a.rank - b.rank);
  const total = traders.reduce((s, x) => s + x.exposure, 0);
  const tabs = [
    ['trade', `Trade (${positions.length})`], ['historique', 'Historique'],
    ['traders', `Traders (${traders.length})`], ['journal', 'Journal'],
    ...(advice || watch ? [['agent', `Agent (${(advice?.summary.count24h ?? 0) + (watch?.summary.count24h ?? 0)})`] as const] : []),
  ] as const;
  return (
    <section>
      <div role="tablist" className="flex gap-5 border-b border-zinc-800 px-4 pt-2.5">
        {tabs.map(([key, name]) => (
          <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
            className={`pb-2 text-sm ${tab === key ? 'border-b-2 border-emerald-400 text-zinc-50' : 'text-zinc-500 hover:text-zinc-300'}`}>
            {name}
          </button>
        ))}
      </div>
      {effect && tab === 'agent' && <EffectPanel effect={effect} />}
      {advice && tab === 'agent' && <AgentSummary advice={advice} />}
      {watch && tab === 'agent' && <WatchPanel watch={watch} />}
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px] tabular-nums">
          {tab === 'trade' && (
            <>
              <thead><tr>{['Symbole', 'Volume', 'Valeur', 'Ouverture', 'Prix', 'Liquidation', 'Funding', 'Profit'].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {positions.length === 0 && <tr><td colSpan={8} className="px-3 py-6 text-center text-zinc-500">Aucune position ouverte.</td></tr>}
                {grouped.main.map((p) => <PositionRows key={p.coin} p={p} />)}
                {grouped.small.length > 0 && (
                  <tr className="border-t border-zinc-800 bg-zinc-900/40">
                    <td className={td}>
                      <button aria-expanded={showSmall} onClick={() => setShowSmall(!showSmall)} className="text-zinc-300 hover:text-zinc-50">
                        <span className="mr-2 inline-block w-3 text-zinc-500">{showSmall ? '▾' : '▸'}</span>
                        {grouped.small.length} petites positions <span className="text-zinc-500">(moins de {pct(SMALL_POSITION_SHARE)} chacune)</span>
                      </button>
                    </td>
                    <td className={td} />
                    <td className={td}>{formatMoney(grouped.smallTotal.value)}</td>
                    <td colSpan={3} />
                    <td className={`${td} ${tone(grouped.smallTotal.funding)}`}>{formatSignedMoney(grouped.smallTotal.funding)}</td>
                    <td className={`${td} font-medium ${tone(grouped.smallTotal.unrealizedPnl)}`}>{formatSignedMoney(grouped.smallTotal.unrealizedPnl)}</td>
                  </tr>
                )}
                {showSmall && grouped.small.map((p) => <PositionRows key={p.coin} p={p} />)}
              </tbody>
            </>
          )}
          {tab === 'historique' && (
            <>
              <thead><tr>{['Heure', 'Symbole', 'Volume', 'Prix moyen', 'Glissement', 'Frais', 'Réalisé', 'Retard', 'Motif'].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {orders.length === 0 && <tr><td colSpan={9} className="px-3 py-6 text-center text-zinc-500">Aucun ordre pour l'instant.</td></tr>}
                {orders.map((o) => (
                  <tr key={o.id} className="border-t border-zinc-900">
                    <td className={`${td} text-zinc-400`}>{time(o.time)}</td>
                    <td className={td}><span className="font-semibold text-zinc-50">{o.coin}</span>
                      <span className={`ml-2 text-[11px] ${sideText(o.sz > 0 ? 'LONG' : 'SHORT')}`}>{o.sz > 0 ? 'achat' : 'vente'}</span></td>
                    <td className={td}>{qty(o.sz)}</td>
                    <td className={td}>{formatPrice(o.avgPx)}</td>
                    <td className={`${td} ${tone(-o.slippage)}`}>{formatSignedMoney(-o.slippage)}</td>
                    <td className={`${td} text-red-400`}>{formatMoney(-o.fee)}</td>
                    <td className={`${td} ${tone(o.realizedPnl)}`}>{o.realizedPnl ? formatSignedMoney(o.realizedPnl) : '—'}</td>
                    <td className={`${td} text-zinc-400`}>{o.lagMs != null ? `${(o.lagMs / 1000).toFixed(1).replace('.', ',')} s` : '—'}</td>
                    <td className={`${td} text-zinc-400`}>{o.reason}</td>
                  </tr>
                ))}
              </tbody>
            </>
          )}
          {tab === 'traders' && (
            <>
              <thead><tr>{['Trader', 'Compte perps', 'Exposition apportée', 'Poids'].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {traders.map((t) => {
                  return (
                    <tr key={t.address} className={`border-t border-zinc-900 ${t.sidelined ? 'opacity-60' : ''}`}>
                      <td className={td}><Trader address={t.address} rank={t.rank} />
                        {t.sidelined && <span title={t.sidelined} className="ml-2 rounded bg-amber-400/10 px-1.5 py-px text-[10px] text-amber-400">mis de côté · {t.sidelined}</span>}</td>
                      <td className={td}>{formatMoney(t.accountValue)}</td>
                      <td className={td}>{formatMoney(t.exposure)}</td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          <span className="h-1.5 w-20 overflow-hidden rounded bg-zinc-800">
                            <span className="block h-1.5 bg-emerald-400" style={{ width: `${total > 0 ? (t.exposure / total) * 100 : 0}%` }} />
                          </span>
                          {total > 0 ? pct(t.exposure / total) : '—'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </>
          )}
          {tab === 'journal' && (
            <tbody>
              {journal.length === 0 && <tr><td className="px-3 py-6 text-center text-zinc-500">Rien à signaler.</td></tr>}
              {journal.map((e, i) => (
                <tr key={`${e.time}-${i}`} className="border-t border-zinc-900">
                  <td className={`${td} w-44 text-zinc-400`}>{time(e.time)}</td>
                  <td className={`px-3 py-2 text-left ${e.kind === 'liquidation' || e.kind === 'erreur' ? 'text-red-400'
                    : e.kind === 'stop' || e.kind === 'garde-fou' ? 'text-amber-400' : e.kind === 'agent' ? 'text-sky-400' : 'text-zinc-200'}`}>{e.message}</td>
                </tr>
              ))}
            </tbody>
          )}
          {advice && tab === 'agent' && (
            <>
              <thead><tr>{['Heure', 'Symbole', 'Valeur', 'Décision', 'Raison', 'Ordre à 1 h', 'Ordre à 24 h'].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {advice.rows.length === 0 && (
                  <tr><td colSpan={7} className="px-3 py-6 text-center text-zinc-500">
                    Aucun avis pour l'instant : l'agent est consulté à l'ouverture d'une crypto ou sur une augmentation d'au moins {dollars(advice.minOrderUsd)}.
                  </td></tr>
                )}
                {advice.rows.map((r) => (
                  <tr key={r.id} className="border-t border-zinc-900 align-top">
                    <td className={`${td} text-zinc-400`}>{time(r.time)}</td>
                    <td className={td}><span className="font-semibold text-zinc-50">{r.coin}</span><SideBadge szi={r.sz} /></td>
                    <td className={td}>{formatMoney(r.valueUsd)}</td>
                    <td className={`${td} ${decisionTone(r.decision)}`}>
                      {r.decision === null ? 'indisponible' : r.decision === 'réduire' ? `réduire à ${pct(r.factor ?? 1)}` : r.decision}
                    </td>
                    <td className="min-w-72 px-3 py-2 text-left text-zinc-300">{r.reason ?? r.failure}</td>
                    <Result v={orderResult(r, r.px1h, advice.feeRate)} />
                    <Result v={orderResult(r, r.px24h, advice.feeRate)} />
                  </tr>
                ))}
              </tbody>
            </>
          )}
        </table>
      </div>
    </section>
  );
}
