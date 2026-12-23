'use client';

import { formatMoney } from '@copyledger/core/format';
import { useState } from 'react';
import { Area, AreaChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

type Point = { time: number; value: number; withAgents?: number };
export type Periods = { '24 h': Point[]; '7 j': Point[]; '30 j': Point[]; Tout: Point[] };

const label = (t: number, span: number) => new Date(t).toLocaleString('fr-FR', span <= 86_400_000
  ? { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' }
  : { day: '2-digit', month: '2-digit', timeZone: 'Europe/Paris' });

/** Repères d'axe sans centimes ; une décimale au plus pour les petits comptes. */
const axis = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
/** Trait de l'estimation « avec agents » : neutre, pour ne pas le lire comme un gain ou une perte. */
const AGENTS_STROKE = '#d4d4d8';

function Key({ stroke, dash, children }: { stroke: string; dash?: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <svg width="18" height="4" aria-hidden><line x1="0" x2="18" y1="2" y2="2" stroke={stroke} strokeWidth="2" strokeDasharray={dash} /></svg>
      {children}
    </span>
  );
}

export function EquityChart({ periods, startingCapital, showAgents = false }: { periods: Periods; startingCapital: number; showAgents?: boolean }) {
  const [period, setPeriod] = useState<keyof Periods>('7 j');
  const data = periods[period];
  const span = data.length > 1 ? data.at(-1)!.time - data[0]!.time : 0;
  const up = (data.at(-1)?.value ?? startingCapital) >= startingCapital;
  const color = up ? '#34d399' : '#f87171';
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
          <Key stroke={color}>Équité</Key>
          {showAgents && <Key stroke={AGENTS_STROKE} dash="4 3">Avec agents (estimée)</Key>}
          <Key stroke="#71717a" dash="2 3">Capital de départ</Key>
        </div>
        <div className="flex gap-0.5 rounded-md bg-zinc-900 p-0.5">
          {(Object.keys(periods) as (keyof Periods)[]).map((p) => (
            <button key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}
              className={`rounded px-2 py-0.5 text-[11px] ${p === period ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-500 hover:text-zinc-300'}`}>
              {p}
            </button>
          ))}
        </div>
      </div>
      {data.length < 2 ? (
        <p className="flex h-64 items-center justify-center text-sm text-zinc-500">Pas encore assez de points sur cette période.</p>
      ) : (
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id="equityFill" x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0" stopColor={color} stopOpacity={0.28} />
                  <stop offset="1" stopColor={color} stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis dataKey="time" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(t) => label(t, span)}
                stroke="#a1a1aa" fontSize={10} tickLine={false} axisLine={false} />
              <YAxis domain={['auto', 'auto']} tickFormatter={(v) => `${axis.format(v)} $`} stroke="#a1a1aa" fontSize={10}
                width={62} tickLine={false} axisLine={false} />
              <ReferenceLine y={startingCapital} stroke="#71717a" strokeDasharray="3 4" />
              <Tooltip labelFormatter={(t) => new Date(Number(t)).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}
                formatter={(v, name) => [formatMoney(Number(v)), String(name)]}
                contentStyle={{ background: '#18181b', border: '1px solid #27272a', borderRadius: 8, fontSize: 12 }} />
              <Area type="monotone" dataKey="value" name="Équité" stroke={color} strokeWidth={2} fill="url(#equityFill)" isAnimationActive={false} />
              {showAgents && (
                <Area type="monotone" dataKey="withAgents" name="Avec agents (estimée)" stroke={AGENTS_STROKE} strokeWidth={1.5}
                  strokeDasharray="4 3" fill="none" isAnimationActive={false} />
              )}
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
