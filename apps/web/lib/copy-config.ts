import path from 'node:path';
import { accountCopyConfig, loadConfig, type CopyConfig } from '@copyledger/core/config';

const repoRoot = path.resolve(process.cwd(), '../..');
let copy: CopyConfig | undefined;

export function getCopyConfig(): CopyConfig {
  copy ??= loadConfig(path.resolve(repoRoot, 'config/scoring.yaml')).copy;
  return copy;
}

let trials: number | undefined;

/** Variantes du score essayées (validation.trials) : le Sharpe déflaté du rapport de validation en dépend. */
export function getValidationTrials(): number {
  trials ??= loadConfig(path.resolve(repoRoot, 'config/scoring.yaml')).validation.trials;
  return trials;
}

export interface CopyAccountOption { id: string | null; label: string }

/** Mode d'un compte réel affiché (un compte réel en mode off n'est pas listé). */
export type LiveMode = 'blanc' | 'reel';

/** Réglages effectifs d'un compte : le principal tel quel, un compte supplémentaire avec son capital et son agent. */
export function getAccountConfig(id: string | null): {
  cfg: CopyConfig; accounts: CopyAccountOption[]; id: string | null; live: LiveMode | null; testnet: boolean;
} {
  const copy = getCopyConfig();
  // Un compte réel coupé (mode off) n'a ni service ni base : il n'apparaît pas.
  const extras = copy.extraAccounts.filter((a) => a.live?.mode !== 'off');
  const accounts: CopyAccountOption[] = [
    { id: null, label: `${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(copy.startingCapital).replace(/\s/g, ' ')} $` },
    ...extras.map((a) => ({ id: a.id, label: a.label })),
  ];
  const extra = id === null ? undefined : extras.find((a) => a.id === id);
  if (!extra) return { cfg: copy, accounts, id: null, live: null, testnet: false };
  const mode = extra.live?.mode;
  return {
    cfg: accountCopyConfig(copy, extra),
    accounts,
    id: extra.id,
    live: mode === 'blanc' || mode === 'reel' ? mode : null,
    testnet: extra.live?.network === 'testnet',
  };
}
