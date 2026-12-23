import { btcPrices, compareToBtc, dailyStopOverrun, DECISION_DATE, dossierMissing, type SamePeriod, type StopOverrun } from '@copyledger/core/copy';
import { collectDossier, collectValidation, CONTROL_ID, getCopyEquity, listCopyOrdersSince, type DossierData } from '@copyledger/core/db';
import type { ValidationReport } from '@copyledger/core/scoring';
import { getAccountConfig, getCopyConfig, getValidationTrials } from '@/lib/copy-config';
import { getAccountDb, getDb } from '@/lib/db';

export interface DossierView extends Omit<DossierData, 'accounts'> {
  accounts: (DossierData['accounts'][number] & { control: boolean; versus: SamePeriod | null; btc: SamePeriod | null; stopOverrun: StopOverrun | null })[];
  unreadable: string[]; // comptes dont la base n'a pas pu être lue
  missing: string[];
  reports: ValidationReport[];
  scoreConclusive: boolean;
  daysLeft: number; // jours pleins avant la décision, 0 une fois la date atteinte
}

/** Le dossier de décision en direct, avec les mêmes calculs que `pnpm dossier:run`. */
export function loadDossier(now: number): DossierView {
  const options = getAccountConfig(null).accounts;
  const unreadable: string[] = [];
  const data = collectDossier(options.map((a) => {
    const { cfg } = getAccountConfig(a.id);
    return {
      id: a.id ?? CONTROL_ID, label: a.label, startingCapital: cfg.startingCapital, feeRate: cfg.feeRate,
      open: () => (a.id === null ? getDb() : getAccountDb(a.id)),
    };
  }), now, (id, err) => {
    console.error(`dossier : compte ${id} illisible : ${err.message}`);
    unreadable.push(options.find((a) => (a.id ?? CONTROL_ID) === id)?.label ?? id);
  });
  const { reports, conclusive } = collectValidation(getDb(), [7, 14], { topN: getCopyConfig().traders, trials: getValidationTrials() });
  const equityOf = (id: string) => getCopyEquity(id === CONTROL_ID ? getDb() : getAccountDb(id), 0, Infinity)
    .map((p) => ({ time: p.time, equity: p.value }));
  let btc: ReturnType<typeof compareToBtc> = [];
  try {
    btc = compareToBtc(btcPrices(listCopyOrdersSince(getDb(), 0)), data.accounts.map((a) => ({ label: a.label, equity: equityOf(a.id) })));
  } catch (err) {
    console.error(`dossier : comparaison au BTC ignorée : ${(err as Error).message}`);
  }
  const overruns = new Map<string, StopOverrun>();
  for (const a of data.accounts) {
    try {
      const { cfg } = getAccountConfig(a.id === CONTROL_ID ? null : a.id);
      overruns.set(a.id, dailyStopOverrun(equityOf(a.id), cfg.dailyStopPct));
    } catch (err) {
      console.error(`dossier : dépassement du stop journalier ignoré pour ${a.label} : ${(err as Error).message}`);
    }
  }
  return {
    ...data,
    accounts: data.accounts.map((a, i) => ({
      ...a, control: a.id === CONTROL_ID, versus: data.comparisons?.demos.find((d) => d.label === a.label)?.result ?? null,
      btc: btc[i]?.result ?? null, // même ordre que data.accounts
      stopOverrun: overruns.get(a.id) ?? null,
    })),
    unreadable, reports, scoreConclusive: conclusive,
    missing: dossierMissing({ accounts: data.accounts, placeboConclusive: data.placeboConclusive, scoreConclusive: conclusive }),
    daysLeft: Math.max(0, Math.ceil((Date.parse(DECISION_DATE) - now) / 86_400_000)),
  };
}
