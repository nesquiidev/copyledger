import type { ReactNode } from 'react';

export const tone = (v: number) => (v >= 0 ? 'text-emerald-400' : 'text-red-400');

/** Un chiffre clé : libellé en capitales, valeur, sous-texte. À poser dans une grille `grid` bordée. */
export function Stat({ label, value, sub, valueClass = 'text-zinc-50' }: {
  label: string; value: string; sub?: ReactNode; valueClass?: string;
}) {
  return (
    <div className="border-r border-zinc-800 px-4 py-3 last:border-r-0">
      <p className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</p>
      <p className={`mt-1 text-[17px] font-semibold tabular-nums ${valueClass}`}>{value}</p>
      {sub && <p className="mt-0.5 text-[11px] tabular-nums text-zinc-400">{sub}</p>}
    </div>
  );
}
