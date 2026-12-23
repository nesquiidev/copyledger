/** Position nette du compte de copie sur une crypto. */
export interface CopyPosition {
  coin: string;
  szi: number; // > 0 long, < 0 short
  entryPx: number;
  openedAt: number;
  funding: number; // funding cumulé : > 0 reçu, < 0 payé
}

/** Journée (heure de Paris) : équité au début, et à la fin une fois close. */
export interface CopyDay {
  day: string; // AAAA-MM-JJ
  startEquity: number;
  endEquity?: number;
}

export interface CopyState {
  balance: number; // capital + réalisé − frais + funding
  positions: CopyPosition[];
  today: CopyDay | null;
  previousDay: CopyDay | null;
}

/** Part d'un trader dans la cible d'une crypto. */
export interface Contribution {
  address: string;
  rank: number;
  share: number; // 0..1
}

export interface CopiedTrader {
  address: string;
  rank: number;
  accountValue: number; // compte perps
  positions: { coin: string; szi: number }[];
  /**
   * Sortie douce : le trader a quitté le top 10 mais ses copies sont conservées. Position signée de chaque crypto à sa sortie :
   * on suit ses réductions et sa fermeture, jamais une augmentation, un retournement ni une nouvelle position.
   */
  exitCaps?: Record<string, number>;
  /** Sortie douce : plafond du rapport part ÷ valeur du compte, figé au premier rééquilibrage suivant la sortie (la copie ne grossit pas si son compte baisse). */
  exitRatio?: number;
}

export interface Target {
  coin: string;
  szi: number;
  contributors: Contribution[];
}

export type OrderReason = 'rééquilibrage' | 'solde' | 'stop journalier' | 'liquidation';

export interface PlannedOrder {
  coin: string;
  sz: number; // > 0 achat, < 0 vente
  reason: OrderReason;
  contributors: Contribution[];
}

export interface FillResult {
  sz: number; // taille exécutée, signée
  avgPx: number;
  midPx: number;
  slippage: number; // coût du glissement en $ (> 0 = défavorable)
  fee: number;
  partial: boolean;
}

export interface CopyOrder {
  time: number;
  coin: string;
  sz: number;
  avgPx: number;
  midPx: number;
  slippage: number;
  fee: number;
  realizedPnl: number; // hors frais
  reason: OrderReason;
  contributors: Contribution[];
  lagMs: number | null; // délai depuis le fill du trader, si connu
}

export interface Valuation {
  equity: number;
  balance: number;
  unrealized: number;
  exposure: number;
  long: number;
  short: number;
  margin: number;
  maintenance: number;
}

export interface LivePosition extends CopyPosition {
  markPx: number;
  value: number;
  unrealizedPnl: number;
  liquidationPx: number | null;
  contributors: Contribution[];
}

export interface LiveTrader {
  address: string;
  rank: number;
  accountValue: number;
  exposure: number; // exposition en $ que ce trader apporte à la cible
  sidelined: string | null; // raison de la mise de côté, jusqu'au lendemain
}

/** Photo du compte écrite toutes les 10 s pour la page. */
export interface LiveSnapshot extends Valuation {
  time: number;
  marginLevel: number | null; // %
  capFactor: number; // 1 = plafond non atteint
  stopped: boolean;
  positions: LivePosition[];
  traders: LiveTrader[];
}

export type JournalKind = 'top10' | 'ordre' | 'stop' | 'liquidation' | 'erreur' | 'garde-fou' | 'agent';

export interface JournalEntry {
  time: number;
  kind: JournalKind;
  message: string;
}
