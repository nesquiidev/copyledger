import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import { costPctPer30Days, DECISION_DATE, DOSSIER_MIN_DAYS, PLACEBO_MIN_VETOS, placeboFacts, type DayResult, type Gaps, type PlaceboVerdict } from '@copyledger/core/copy';
import { dec1, dec2, formatMoney, formatSignedMoney } from '@copyledger/core/format';
import { Badge } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { Stat, tone } from '@/components/ui/Stat';
import { loadDossier, type DossierView } from '@/lib/dossier';

export const dynamic = 'force-dynamic';

type Account = DossierView['accounts'][number];

const PLACEBO_TEXT: Record<PlaceboVerdict, string> = {
  'trop-peu-de-vetos': 'trop peu de vetos', 'groupe-trop-petit': 'trop peu d\'ordres comparables',
  'au-dessus-du-hasard': 'mieux que le hasard', indistinguable: 'pas mieux que le hasard',
};
const signed = (x: number) => `${x >= 0 ? '+' : ''}${dec1(x)}`;
const dayMonth = (t: number) => new Date(t).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', timeZone: 'UTC' });
const share = (g: Gaps) => (g.spanMs > 0 ? `${dec1((g.totalMs / g.spanMs) * 100)} %` : '—');
const gapCount = (g: Gaps) => `${g.short + g.long} trou${g.short + g.long > 1 ? 's' : ''}`;

/** Au moins un trou fini : le trou en cours n'a pas encore de variation d'équité. */
const closedGaps = (g: Gaps) => g.short + g.long - (g.openMs > 0 ? 1 : 0) > 0;

/** Une case du tableau : la valeur, et une précision dessous. */
function Cell({ value, sub, color = '' }: { value: string; sub?: string; color?: string }) {
  return (
    <td className="px-2 py-1.5 text-right align-top tabular-nums sm:px-3">
      <span className={`whitespace-nowrap ${color}`}>{value}</span>
      {sub && <span className="block text-[11px] text-zinc-500">{sub}</span>}
    </td>
  );
}

const day = (d: DayResult | null) => (d === null ? <Cell value="—" /> : <Cell value={`${signed(d.pct)} %`} sub={dayMonth(d.day)} color={tone(d.pct)} />);

const ROWS: { group: string; rows: { label: string; cell: (a: Account) => ReactNode }[] }[] = [
  { group: 'Depuis le début', rows: [
    { label: 'Équité', cell: (a) => <Cell value={formatMoney(a.performance.finalEquity)} sub={`${dec1(a.performance.days)} jours`} /> },
    { label: 'Rendement', cell: (a) => <Cell value={`${signed(a.performance.returnPct)} %`} color={tone(a.performance.returnPct)} /> },
    { label: 'Pire baisse', cell: (a) => <Cell value={`${dec1(a.performance.maxDrawdownPct)} %`} /> },
    { label: 'Exposition actuelle', cell: (a) => <Cell value={a.exposure === null ? '—' : `${dec1(a.exposure)}×`} /> },
    { label: 'Arrêts journaliers déclenchés', cell: (a) => <Cell value={String(a.stops)} /> },
  ] },
  { group: 'Sur la même période que le témoin', rows: [
    { label: 'Rendement', cell: (a) => (a.control ? <Cell value="témoin" color="text-zinc-500" /> : a.versus === null ? <Cell value="—" />
      : <Cell value={`${signed(a.versus.demo.returnPct)} %`} sub={`témoin ${signed(a.versus.control.returnPct)} %`} color={tone(a.versus.demo.returnPct)} />) },
    { label: 'Écart', cell: (a) => {
      if (a.versus === null) return <Cell value="—" color="text-zinc-500" />;
      const gap = a.versus.demo.returnPct - a.versus.control.returnPct;
      return <Cell value={`${signed(gap)} pts`} sub={`depuis le ${dayMonth(a.versus.from)}`} color={tone(gap)} />;
    } },
  ] },
  { group: 'Face au BTC gardé (même période, sans levier)', rows: [
    { label: 'Rendement', cell: (a) => (a.btc === null ? <Cell value="—" />
      : <Cell value={`${signed(a.btc.demo.returnPct)} %`} sub={`BTC ${signed(a.btc.control.returnPct)} %`} color={tone(a.btc.demo.returnPct)} />) },
    { label: 'Écart', cell: (a) => {
      if (a.btc === null) return <Cell value="—" color="text-zinc-500" />;
      const gap = a.btc.demo.returnPct - a.btc.control.returnPct;
      const to = a.btc.from + a.btc.days * 86_400_000;
      return <Cell value={`${signed(gap)} pts`} sub={`du ${dayMonth(a.btc.from)} au ${dayMonth(to)}`} color={tone(gap)} />;
    } },
  ] },
  { group: 'Coûts', rows: [
    { label: 'Frais et glissement', cell: (a) => <Cell value={formatMoney(a.performance.fees + a.performance.slippage)} /> },
    { label: 'Au rythme de 30 jours, en % du capital', cell: (a) => {
      const cost = costPctPer30Days(a.performance, a.startingCapital);
      return <Cell value={cost === null ? '—' : `${dec1(cost)} %`} />;
    } },
    { label: 'Funding', cell: (a) => <Cell value={formatSignedMoney(a.performance.funding)} /> },
  ] },
  { group: 'Jour par jour (jours UTC complets)', rows: [
    { label: 'Gagnants / perdants', cell: (a) => <Cell value={`${a.daily.wins} / ${a.daily.losses}`} /> },
    { label: 'Pire jour', cell: (a) => day(a.daily.worst) },
    { label: 'Meilleur jour', cell: (a) => day(a.daily.best) },
  ] },
  { group: 'Stop journalier (jours de Paris)', rows: [
    { label: 'Jours au seuil ou au-delà',cell: (a) => (a.stopOverrun === null ? <Cell value="—" />
      : <Cell value={`${a.stopOverrun.hit} / ${a.stopOverrun.days}`} sub={`stop à −${(a.stopOverrun.stopPct * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %`} />) },
    { label: 'Pire creux dans un jour', cell: (a) => day(a.stopOverrun?.worstLow ?? null) },
    { label: 'Pire fin d\'un de ces jours', cell: (a) => day(a.stopOverrun?.worstClose ?? null) },
  ] },
  { group: 'Temps sans relevé (trous de 10 min et plus)', rows: [
    { label: 'Depuis le début', cell: (a) => <Cell value={share(a.gaps)} sub={gapCount(a.gaps)} /> },
    { label: '48 dernières heures', cell: (a) => <Cell value={share(a.recentGaps)} sub={gapCount(a.recentGaps)} /> },
    { label: 'Variation d\'équité en trou, depuis le début', cell: (a) => {
      if (!closedGaps(a.gaps)) return <Cell value="—" />;
      const result = a.performance.finalEquity - a.startingCapital;
      return <Cell value={formatSignedMoney(a.gaps.moveUsd)} sub={`sur ${formatSignedMoney(result)} au total`} color={tone(a.gaps.moveUsd)} />;
    } },
    { label: 'Pire perte sur un trou, depuis le début', cell: (a) => (!closedGaps(a.gaps) || a.gaps.worstMoveUsd === 0 ? <Cell value="—" />
      : <Cell value={formatSignedMoney(a.gaps.worstMoveUsd)} color={tone(a.gaps.worstMoveUsd)} />) },
  ] },
];

export default function DecisionPage() {
  const now = Date.now();
  const d = loadDossier(now);
  const shortest = d.accounts.length ? Math.min(...d.accounts.map((a) => a.performance.days)) : 0;
  // Le montant du superviseur n'est coloré que si, sur le témoin, il dépasse le hasard. La veille n'a aucun contrôle qui conclue.
  const controlId = d.accounts.find((a) => a.control)?.id;
  const beatsChance = d.placebo.find((p) => p.id === controlId)?.result.verdict === 'au-dessus-du-hasard';
  const yes = (ok: boolean) => ({ value: ok ? 'concluant' : 'pas concluant', valueClass: `text-[14px] ${ok ? 'text-zinc-50' : 'text-amber-400'}` });

  return (
    <div className="space-y-4">
      <Panel title={`Décision du ${new Date(DECISION_DATE).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`}
        right={<span className="text-xs text-zinc-400">calculé à {new Date(now).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</span>}>
        <div className="grid grid-cols-2 md:grid-cols-4">
          <Stat label="Jours restants" value={String(d.daysLeft)} />
          <Stat label="Données" value={`${dec1(shortest)} j`} sub={`démo la plus récente, ${DOSSIER_MIN_DAYS} j attendus`} valueClass={shortest < DOSSIER_MIN_DAYS ? 'text-amber-400' : undefined} />
          <Stat label="Contrôle placebo" {...yes(d.placeboConclusive)} />
          <Stat label="Validation du score" {...yes(d.scoreConclusive)} />
        </div>
        {d.missing.length > 0 && (
          <div className="border-t border-zinc-800 px-4 py-3">
            <h3 className="text-[10px] uppercase tracking-wider text-zinc-500">Ce qui manque pour conclure</h3>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-zinc-300">{d.missing.map((m) => <li key={m}>{m}</li>)}</ul>
          </div>
        )}
        {d.unreadable.length > 0 && <p className="border-t border-zinc-800 px-4 py-2 text-red-400">Base illisible, compte absent de la page : {d.unreadable.join(', ')}.</p>}
      </Panel>

      <Panel title="Les démos côte à côte">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="border-b border-zinc-800">
              <tr>
                <td />
                {d.accounts.map((a) => (
                  <th key={a.id} scope="col" className="px-2 py-2 text-right font-semibold text-zinc-50 sm:px-3">
                    <Link className="hover:underline" href={a.control ? '/copie' : `/copie?compte=${a.id}`}>{a.label}</Link>
                  </th>
                ))}
              </tr>
            </thead>
            {ROWS.map((g) => (
              <tbody key={g.group} className="divide-y divide-zinc-900 border-b border-zinc-800 last:border-b-0">
                <tr><th scope="rowgroup" colSpan={d.accounts.length + 1} className="px-4 pb-1.5 pt-3 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-500">{g.group}</th></tr>
                {g.rows.map((r) => (
                  <tr key={r.label}>
                    <th scope="row" className="py-1.5 pl-4 pr-2 text-left align-top font-normal text-zinc-400">{r.label}</th>
                    {d.accounts.map((a) => <Fragment key={a.id}>{r.cell(a)}</Fragment>)}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
        <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-500">
          Démos simulées, aucun argent réel. Frais et glissement sont déjà déduits de l'équité. Le témoin entre dans la période commune avec
          des positions déjà ouvertes : la comparaison est une tendance, pas une preuve. Les prix du BTC sont relevés lors des ordres BTC du
          témoin (la période commence et finit à l'un d'eux : le rendement peut donc différer de celui depuis le début), sans les frais ni le
          funding d'une détention : là aussi, une tendance et non une preuve. Le stop journalier bloque les augmentations mais ne
          ferme aucune position de lui-même : la perte d'un jour peut dépasser son seuil. « Jours au seuil ou au-delà », mesuré sur un
          relevé par minute, peut différer de « Arrêts journaliers déclenchés ». La variation d'équité pendant les trous terminés est ce
          que les positions figées ont gagné ou perdu (sans le funding des heures manquées ; une liquidation à la reprise y est comprise,
          frais et glissement inclus), pas l'écart avec une copie sans trou, qui peut être dans un sens comme dans l'autre.
        </p>
      </Panel>

      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="Effet des agents" right={<Link href="/copie" className="text-xs text-zinc-400 hover:text-zinc-200">détail →</Link>}>
          <div className="grid grid-cols-2">
            {([['Superviseur', d.agents.superviseur, beatsChance], ['Veille', d.agents.veille, false]] as const).map(([label, e, colored]) => (
              <Stat key={label} label={label} value={formatSignedMoney(e.net)} valueClass={colored ? tone(e.net) : undefined} sub={`${e.n} événements mesurés`} />
            ))}
          </div>
          <ul className="divide-y divide-zinc-900 border-t border-zinc-800">
            {d.placebo.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                <span>{p.label}</span>
                <span className="text-[11px] text-zinc-500">{p.result.vetos} vetos sur {PLACEBO_MIN_VETOS} nécessaires</span>
                <span className="ml-auto"><Badge tone={p.result.verdict === 'au-dessus-du-hasard' ? 'green' : p.result.verdict === 'indistinguable' ? 'zinc' : 'amber'}>{PLACEBO_TEXT[p.result.verdict]}</Badge></span>
                <div className="basis-full space-y-1 break-words text-[11px] text-zinc-400">
                  {/* « 0 vetos » est déjà écrit sur la ligne : la phrase « aucun veto » n'est pas répétée. */}
                  {placeboFacts(p.result).slice(p.result.vetos === 0 ? 1 : 0).map((f) => <p key={f}>{f.replace(/(\d) (?=\d{3}(?!\d)|\$|%)/g, '$1\u00a0')}</p>)}
                </div>
              </li>
            ))}
          </ul>
          <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-500">
            {d.agentsAccount ? `Montants mesurés sur le compte ${d.agentsAccount} seulement. ` : ''}Les agents observent sans agir : c'est ce qui aurait été évité (+) ou manqué (−) à 24 h.
          </p>
        </Panel>

        <Panel title="Validation du score" right={<Link href="/validation" className="text-xs text-zinc-400 hover:text-zinc-200">détail →</Link>}>
          <ul className="divide-y divide-zinc-900">
            {d.reports.map((r) => (
              <li key={r.horizonDays} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                <span>À {r.horizonDays} jours</span>
                <span className="text-[11px] text-zinc-500">{r.spearman.n} traders mesurés{r.spearman.rho === null ? '' : `, corrélation ${dec2(r.spearman.rho)}`}</span>
                <span className="ml-auto"><Badge tone={r.verdict === 'le score se démarque' ? 'green' : r.verdict === 'le témoin fait mieux' ? 'red' : r.verdict === 'trop peu de données' ? 'amber' : 'zinc'}>{r.verdict}</Badge></span>
              </li>
            ))}
          </ul>
          <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-500">Le score choisit-il de meilleurs traders que le classement brut ? Mesuré après chaque découverte.</p>
        </Panel>
      </div>
    </div>
  );
}
