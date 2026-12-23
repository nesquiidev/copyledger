import type { ReactNode } from 'react';

export const TH = 'px-3 py-2 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-500';
export const TD = 'px-3 py-1.5 tabular-nums';
/** Colonnes de chiffres : alignées à droite, pour comparer les ordres de grandeur d'une ligne à l'autre. */
export const THN = TH.replace('text-left', 'text-right');
export const TDN = `${TD} whitespace-nowrap text-right`;

/** En-têtes d'un tableau ; ceux de `numeric` sont alignés à droite. */
export const heads = (labels: string[], numeric: string[] = []) =>
  labels.map((h) => <th key={h} className={numeric.includes(h) ? THN : TH}>{h}</th>);

/** Tableau dense : `head` reçoit les `<th className={TH}>`, `children` les `<tr>`. */
export function Table({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead className="border-b border-zinc-800"><tr>{head}</tr></thead>
        <tbody className="divide-y divide-zinc-900">{children}</tbody>
      </table>
    </div>
  );
}
