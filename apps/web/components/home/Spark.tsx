'use client';

import { Line, LineChart, ReferenceLine, ResponsiveContainer, YAxis } from 'recharts';

/** Mini-courbe d'équité : verte au-dessus du capital de départ, rouge en dessous ; le pointillé marque ce capital. */
export function Spark({ data, startingCapital }: { data: { time: number; value: number }[]; startingCapital: number }) {
  if (data.length < 2) return <p className="px-2 text-[11px] text-zinc-600">pas assez de points</p>;
  const up = data[data.length - 1]!.value >= startingCapital;
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data}>
        <YAxis hide domain={[(min: number) => Math.min(min, startingCapital), (max: number) => Math.max(max, startingCapital)]} />
        <ReferenceLine y={startingCapital} stroke="#71717a" strokeDasharray="2 3" />
        <Line type="monotone" dataKey="value" stroke={up ? '#34d399' : '#f87171'} dot={false} strokeWidth={1.5} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}
