import Link from 'next/link';
import { dec1, formatMoney, formatSignedMoney } from '@copyledger/core/format';
import { Badge } from '@/components/ui/Badge';
import { Stat, tone } from '@/components/ui/Stat';
import type { DemoView } from '@/lib/demos';
import { Spark } from './Spark';

/** Carte d'une démo : équité, gain du jour, exposition, courbe sur 7 jours ; un clic ouvre la page Copie du compte. */
export function DemoCard({ demo }: { demo: DemoView }) {
  const s = demo.summary;
  return (
    <Link href={demo.id === null ? '/copie' : `/copie?compte=${demo.id}`}
      className="block overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 text-[12.5px] transition hover:border-zinc-600">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-2.5">
        <h3 className="text-sm font-semibold text-zinc-50">{demo.label}</h3>
        {demo.badge && <Badge tone="amber">{demo.badge}</Badge>}
        {s !== null && <span className="ml-auto text-[11px] tabular-nums text-zinc-400" title="Plus forte baisse depuis un sommet, depuis le début">pire baisse {dec1(demo.maxDrawdownPct)} %</span>}
      </div>
      {s === null ? <p className="px-4 py-6 text-zinc-500">en attente du worker</p> : (
        <>
          <div className="grid grid-cols-2 border-b border-zinc-800">
            <Stat label="Équité" value={formatMoney(s.equity)} valueClass={tone(s.sinceStart)}
              sub={<span className={tone(s.sinceStart)}>
                {formatSignedMoney(s.sinceStart)}{s.sinceStartPct === null ? '' : ` · ${s.sinceStartPct >= 0 ? '+' : ''}${dec1(s.sinceStartPct * 100)} %`}
              </span>} />
            <Stat label="Jour" value={s.dayPnl === null ? '—' : formatSignedMoney(s.dayPnl)}
              valueClass={s.dayPnl === null ? 'text-zinc-500' : tone(s.dayPnl)}
              sub={s.exposureX === null ? undefined : `exposition ${dec1(s.exposureX)}×`} />
          </div>
          <div className="h-16 px-2 py-2"><Spark data={demo.spark} startingCapital={demo.startingCapital} /></div>
        </>
      )}
    </Link>
  );
}
