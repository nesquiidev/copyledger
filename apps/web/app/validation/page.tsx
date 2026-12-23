import Link from 'next/link';
import { formatRoi, rejectionLabel } from '@copyledger/core/dashboard';
import { listLatestCandidates, listValidationRows, validationMeta } from '@copyledger/core/db';
import { dec2, shortAddr } from '@copyledger/core/format';
import { deflatedLine, validationReport, type Verdict } from '@copyledger/core/scoring';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Panel } from '@/components/ui/Panel';
import { Stat } from '@/components/ui/Stat';
import { heads, Table, TD, TDN } from '@/components/ui/Table';
import { getCopyConfig, getValidationTrials } from '@/lib/copy-config';
import { getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

const HORIZONS = [7, 14] as const;
const VERDICT_TONE: Record<Verdict, BadgeTone> = {
  'trop peu de données': 'amber', 'le score se démarque': 'green', 'pas de différence visible': 'zinc', 'le témoin fait mieux': 'red',
};
const day = (t: number | null) => (t === null ? '—' : new Date(t).toLocaleDateString('fr-FR'));

export default async function ValidationPage({ searchParams }: { searchParams: Promise<{ statut?: string; tri?: string }> }) {
  const { statut, tri } = await searchParams;
  const db = getDb();
  const meta = validationMeta(db);
  if (meta.runs === 0) {
    return (
      <Panel title="Validation du score">
        <p className="px-4 py-6 text-zinc-500">Aucune découverte enregistrée : la photo des candidats est prise à chaque découverte (toutes les 24 h).</p>
      </Panel>
    );
  }
  const topN = getCopyConfig().traders;
  const reports = HORIZONS.map((h) => validationReport(listValidationRows(db, h), { topN, horizonDays: h, trials: getValidationTrials() }));
  let candidates = listLatestCandidates(db);
  if (statut === 'retenu' || statut === 'rejeté') candidates = candidates.filter((c) => c.status === statut);
  if (tri === 'score') candidates = [...candidates].sort((a, b) => (a.scoreRank ?? 1e9) - (b.scoreRank ?? 1e9));
  const link = (label: string, params: Record<string, string>, active: boolean) => (
    <Link key={label} href={`/validation?${new URLSearchParams(params).toString()}`} className={active ? 'text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'}>{label}</Link>
  );

  return (
    <div className="space-y-4">
      <Panel title="Validation du score">
        <div className="grid grid-cols-2 md:grid-cols-4">
          <Stat label="Découvertes" value={String(meta.runs)} sub={`du ${day(meta.firstRun)} au ${day(meta.lastRun)}`} />
          <Stat label="Traders distincts" value={String(meta.traders)} />
          {reports.map((r) => (
            <Stat key={r.horizonDays} label={`Verdict à ${r.horizonDays} jours`} value={r.verdict} valueClass="text-[14px] text-zinc-50" />
          ))}
        </div>
        <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-500">
          Le ROI est celui du compte du trader, mesuré 7 et 14 jours après chaque découverte : gain hors dépôts et retraits, rapporté à la
          valeur moyenne du compte sur la période. Les groupes se recoupent : c'est une tendance, pas une preuve.
        </p>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-2">
        {reports.map((r) => (
          <Panel key={r.horizonDays} title={`Horizon ${r.horizonDays} jours`} right={<Badge tone={VERDICT_TONE[r.verdict]}>{r.verdict}</Badge>}>
            <Table head={heads(['Groupe', 'Traders', 'ROI moyen', 'ROI médian', 'Gagnants'], ['Traders', 'ROI moyen', 'ROI médian', 'Gagnants'])}>
              {r.groups.map((g) => (
                <tr key={g.key}>
                  <td className={TD}>{g.label}</td>
                  <td className={TDN}>{g.stats.n}</td>
                  <td className={TDN}>{formatRoi(g.stats.mean)}</td>
                  <td className={TDN}>{formatRoi(g.stats.median)}</td>
                  <td className={TDN}>{g.stats.positiveShare === null ? '—' : `${Math.round(g.stats.positiveShare * 100)} %`}</td>
                </tr>
              ))}
            </Table>
            <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-400">
              Corrélation de Spearman score / ROI : {r.spearman.rho === null ? '—' : dec2(r.spearman.rho)} ({r.spearman.n} traders)
              {r.diff !== null && <> · écart top score − témoin : {formatRoi(r.diff)}</>}
            </p>
            <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-zinc-400">{deflatedLine(r)}</p>
            {r.warnings.length > 0 && (
              <ul className="space-y-0.5 border-t border-zinc-800 px-4 py-2 text-[11px] text-amber-400">
                {r.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
          </Panel>
        ))}
      </div>

      <Panel
        title="Candidats de la dernière découverte"
        right={<span className="flex gap-3 text-xs">
          {link('tous', {}, !statut)}{link('retenus', { statut: 'retenu' }, statut === 'retenu')}{link('rejetés', { statut: 'rejeté' }, statut === 'rejeté')}
          <span className="text-zinc-700">|</span>
          {link('rang brut', statut ? { statut } : {}, tri !== 'score')}{link('rang par score', { ...(statut ? { statut } : {}), tri: 'score' }, tri === 'score')}
        </span>}
      >
        <Table head={heads(['Rang brut', 'Wallet', 'Statut', 'Rang score', 'Score', 'Motifs de rejet', 'ROI 7 j', 'ROI 14 j'], ['Rang score', 'Score', 'ROI 7 j', 'ROI 14 j'])}>
          {candidates.map((c) => (
            <tr key={c.id}>
              <td className={TD}>{c.rawRank}</td>
              <td className={TD}><Link className="hover:underline" href={`/wallet/${c.address}`}>{shortAddr(c.address)}</Link></td>
              <td className={TD}><Badge tone={c.status === 'retenu' ? 'green' : 'red'}>{c.status}</Badge></td>
              <td className={TDN}>{c.scoreRank ?? '—'}</td>
              <td className={TDN}>{c.score !== null ? dec2(c.score) : '—'}</td>
              <td className={`${TD} text-zinc-400`}>{c.reasons.length > 0 ? c.reasons.map(rejectionLabel).join(', ') : '—'}</td>
              <td className={TDN}>{formatRoi(c.roi7)}</td>
              <td className={TDN}>{formatRoi(c.roi14)}</td>
            </tr>
          ))}
        </Table>
        {candidates.length === 0 && <p className="px-4 py-6 text-zinc-500">Aucun candidat pour ce filtre.</p>}
      </Panel>
    </div>
  );
}
