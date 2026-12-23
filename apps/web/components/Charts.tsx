'use client';

import { dec2, formatUsd } from '@copyledger/core/format';
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

type Point = { time: number; value: number };
const FORMATS = { usd: formatUsd, score: dec2 } as const;
const day = (t: number) => new Date(t).toLocaleDateString('fr-FR');

export function TimeChart({ data, label, kind }: { data: Point[]; label: string; kind: keyof typeof FORMATS }) {
  const format = FORMATS[kind];
  if (data.length < 2) return <p className="text-sm text-zinc-500">{label} : pas assez de points.</p>;
  return (
    <div className="h-56">
      <p className="mb-1 text-sm text-zinc-400">{label}</p>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data}>
          <XAxis dataKey="time" tickFormatter={day} stroke="#71717a" fontSize={11} />
          <YAxis stroke="#71717a" fontSize={11} tickFormatter={format} width={70} />
          <Tooltip labelFormatter={(t) => day(Number(t))} formatter={(v) => format(Number(v))}
            contentStyle={{ background: '#18181b', border: 'none' }} />
          <Line type="monotone" dataKey="value" stroke="#34d399" dot={false} strokeWidth={2} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
