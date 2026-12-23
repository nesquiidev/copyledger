import { agentEffect, effectView, parisDay, reportedMode, summarizeAdvice, summarizeWatch, withAgentEffect } from '@copyledger/core/copy';
import { getCopyEquity, getCopyOverview, listAdvice, listAdviceBetween, listWatchBetween, listWatchOverrides, listWatchProposals } from '@copyledger/core/db';
import { dec1, formatMoney, formatSignedMoney } from '@copyledger/core/format';
import Link from 'next/link';
import { AutoRefresh } from '@/components/copy/AutoRefresh';
import { CopyTabs } from '@/components/copy/CopyTabs';
import { EquityChart } from '@/components/copy/EquityChart';
import { getAccountConfig, type CopyAccountOption } from '@/lib/copy-config';
import { getAccountDb, getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

const HOUR = 3_600_000;
const tone = (v: number) => (v >= 0 ? 'text-emerald-400' : 'text-red-400');

function Stat({ label, value, sub, valueClass = 'text-zinc-50', children }: {
  label: string; value: string; sub?: React.ReactNode; valueClass?: string; children?: React.ReactNode;
}) {
  return (
    <div className="border-r border-zinc-800 px-4 py-3 last:border-r-0">
      <p className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</p>
      <p className={`mt-1 text-[17px] font-semibold tabular-nums ${valueClass}`}>{value}</p>
      {sub && <p className="mt-0.5 text-[11px] tabular-nums text-zinc-400">{sub}</p>}
      {children}
    </div>
  );
}

function Row({ label, value, className = '', dot }: { label: string; value: string; className?: string; dot?: string }) {
  return <div className="flex justify-between py-0.5"><span className="flex items-center gap-2 text-zinc-400">{dot && <span className={`h-2 w-2 rounded-full ${dot}`} />}{label}</span><span className={`tabular-nums ${className}`}>{value}</span></div>;
}

function AccountSelector({ accounts, current }: { accounts: CopyAccountOption[]; current: string | null }) {
  if (accounts.length < 2) return null;
  return (
    <nav className="flex items-center gap-3 text-sm" aria-label="Compte">
      {accounts.map((a) => (
        <Link key={a.id ?? 'main'} href={a.id === null ? '/copie' : `/copie?compte=${a.id}`}
          className={a.id === current ? 'text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'}>
          {a.label}
        </Link>
      ))}
    </nav>
  );
}

export default async function CopiePage({ searchParams }: { searchParams: Promise<{ compte?: string }> }) {
  const { compte } = await searchParams;
  const { cfg, accounts, id: accountId, live: liveMode, testnet } = getAccountConfig(compte ?? null);
  const db = accountId === null ? getDb() : getAccountDb(accountId);
  const now = Date.now();
  const o = getCopyOverview(db, { orderLimit: 200, journalLimit: 200, now });
  const shown = reportedMode(cfg.supervisor.mode);
  const adviceOn = !(accountId !== null && cfg.supervisor.mode === 'off');
  // La veille ne concerne que les comptes de démonstration, et seulement si elle est allumée pour ce compte.
  const watchMode = cfg.watch.mode === 'off' || liveMode !== null ? null : cfg.watch.mode;
  const watchOn = watchMode !== null;
  const adviceAll = adviceOn ? listAdviceBetween(db, 0, now + 1) : [];
  const watchAll = watchOn ? listWatchBetween(db, 0, now + 1) : [];
  const advice = !adviceOn ? undefined : {
    mode: cfg.supervisor.mode,
    shownMode: shown,
    summary: summarizeAdvice(adviceAll, cfg.feeRate, now, shown),
    rows: listAdvice(db, 200, shown),
    feeRate: cfg.feeRate,
    minOrderUsd: cfg.supervisor.minOrderUsd,
  };
  const watch = watchMode === null ? undefined : {
    mode: watchMode,
    accountId,
    now,
    summary: summarizeWatch(watchAll, now),
    rows: listWatchProposals(db, 100),
    overrides: listWatchOverrides(db),
  };
  // Effet cumulé des agents (mesuré à 24 h, mode observation) : courbe « avec agents » et bloc de l'onglet Agent.
  const effectAll = agentEffect(adviceAll, watchAll, cfg.feeRate);
  const { events: effectEvents, ...effectSummary } = effectAll;
  const effect = adviceOn || watchOn ? { summary: effectSummary, view: effectView(effectAll, cfg.startingCapital) } : undefined;
  const showAgents = effect?.view.showLine ?? false;
  const withEffect = <T extends { time: number; value: number }>(pts: T[]) => (showAgents ? withAgentEffect(pts, effectEvents) : pts);
  const live = o.live;
  const periods = {
    '24 h': withEffect(getCopyEquity(db, now - 24 * HOUR, 300)),
    '7 j': withEffect(getCopyEquity(db, now - 7 * 24 * HOUR, 400)),
    '30 j': withEffect(getCopyEquity(db, now - 30 * 24 * HOUR, 500)),
    Tout: withEffect(getCopyEquity(db, 0, 600)),
  };

  if (!live) {
    return (
      <div className="space-y-2">
        <AccountSelector accounts={accounts} current={accountId} />
        <AutoRefresh updatedAt={null} />
        <p className="text-zinc-500">La copie démarre avec le worker : première photo du compte dans 10 secondes.</p>
      </div>
    );
  }
  const today = o.today && o.today.day === parisDay(now) ? o.today : null;
  const dayPnl = today ? live.equity - today.startEquity : null;
  const sinceStart = live.equity - cfg.startingCapital;
  const level = live.marginLevel;
  const levelWidth = level === null ? 100 : Math.min(100, Math.max(4, (level / 1000) * 100));
  const levelColor = level === null || level > 300 ? 'bg-emerald-400' : level > 150 ? 'bg-amber-400' : 'bg-red-400';
  const longShare = live.exposure > 0 ? (live.long / live.exposure) * 100 : 50;

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 text-[12.5px] text-zinc-200">
      <div className="flex items-center gap-4 border-b border-zinc-800 px-4 py-2.5">
        <h1 className="text-sm font-semibold text-zinc-50">Copie du top {cfg.traders}</h1>
        {liveMode === 'blanc' && <span className="rounded bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-400">à blanc</span>}
        {liveMode === 'reel' && <span className="rounded bg-red-400/10 px-2 py-0.5 text-[11px] text-red-400">réel</span>}
        {testnet && <span className="rounded bg-sky-400/10 px-2 py-0.5 text-[11px] text-sky-400">réseau de test (faux USDC)</span>}
        <AccountSelector accounts={accounts} current={accountId} />
        {live.stopped && <span className="rounded bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-400">stop journalier actif</span>}
        {live.capFactor < 1 && <span className="rounded bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-400">plafond {cfg.maxLeverage}× atteint : cibles à {Math.round(live.capFactor * 100)} %</span>}
        <span className="ml-auto"><AutoRefresh updatedAt={live.time} /></span>
      </div>

      <div className="grid grid-cols-2 border-b border-zinc-800 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Solde" value={formatMoney(live.balance)} sub={`capital de départ ${formatMoney(cfg.startingCapital)}`} />
        <Stat label="Équité" value={formatMoney(live.equity)} valueClass={tone(sinceStart)}
          sub={<span className={tone(sinceStart)}>{formatSignedMoney(sinceStart)} · {sinceStart >= 0 ? '+' : ''}{dec1((sinceStart / cfg.startingCapital) * 100)} %</span>} />
        <Stat label="Jour" value={dayPnl === null ? '—' : formatSignedMoney(dayPnl)} valueClass={dayPnl === null ? 'text-zinc-500' : tone(dayPnl)}
          sub={today ? `stop à ${formatMoney(-today.startEquity * cfg.dailyStopPct)}` : undefined} />
        <Stat label="Marge" value={formatMoney(live.margin)} sub={`exposition ${live.equity > 0 ? dec1(live.exposure / live.equity) : '—'}×`} />
        <Stat label="Marge libre" value={formatMoney(live.equity - live.margin)}
          sub={<>funding 24 h <span className={tone(o.costs.funding24h)}>{formatSignedMoney(o.costs.funding24h)}</span></>} />
        <Stat label="Niveau de marge" value={level === null ? '—' : `${Math.round(level)} %`}>
          <div className="mt-2 h-1 rounded bg-zinc-800"><div className={`h-1 rounded ${levelColor}`} style={{ width: `${levelWidth}%` }} /></div>
        </Stat>
      </div>

      <div className="grid border-b border-zinc-800 lg:grid-cols-[2.2fr_1fr]">
        <div className="border-zinc-800 px-4 py-3 lg:border-r">
          <EquityChart periods={periods} startingCapital={cfg.startingCapital} showAgents={showAgents} />
        </div>
        <div className="px-4 py-3">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">Exposition par sens</p>
          <div className="my-2 flex h-2 gap-0.5 overflow-hidden rounded">
            <div className="bg-long" style={{ width: `${longShare}%` }} />
            <div className="bg-short" style={{ width: `${100 - longShare}%` }} />
          </div>
          <Row label="Long" value={formatMoney(live.long)} dot="bg-long" />
          <Row label="Short" value={formatMoney(live.short)} dot="bg-short" />
          <p className="mt-3 text-[10px] uppercase tracking-wider text-zinc-500">Coûts cumulés</p>
          <Row label="Frais" value={formatMoney(-o.costs.fees)} className="text-red-400" />
          <Row label="Glissement" value={formatSignedMoney(-o.costs.slippage)} className={tone(-o.costs.slippage)} />
          <Row label="Funding" value={formatSignedMoney(o.costs.funding)} className={tone(o.costs.funding)} />
          <Row label="Retard moyen sur le trader"
            value={o.costs.avgLagMs === null ? '—' : `${(o.costs.avgLagMs / 1000).toFixed(1).replace('.', ',')} s`} />
        </div>
      </div>

      <CopyTabs live={live} orders={o.orders} journal={o.journal} advice={advice} watch={watch} effect={effect} />

      <div className="flex flex-wrap gap-5 border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-500">
        <span>Carnet Hyperliquid · frais taker {(cfg.feeRate * 100).toFixed(3).replace('.', ',')} %</span>
        <span>Rééquilibrage à chaque relevé et toutes les {cfg.rebalanceIntervalMs / 1000} s · ordre minimum {formatMoney(cfg.minOrderUsd)}</span>
        <span>Marge cross au levier max de chaque crypto</span>
      </div>
    </div>
  );
}
