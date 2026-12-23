import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const nonNeg = z.number().min(0);

const weightsSchema = z.object({
  winRate: nonNeg,
  profitFactor: nonNeg,
  roi30d: nonNeg,
  roiAllTime: nonNeg,
  maxDrawdown: nonNeg,
  tradeCount: nonNeg,
  avgHoldMinutes: nonNeg,
  accountValue: nonNeg,
  avgLeverage: nonNeg,
});

const filtersSchema = z.object({
  minAccountValue: nonNeg,
  minTradeCount: z.number().int().min(0),
  minAvgHoldMinutes: nonNeg,
  maxDrawdownLimit: z.number().min(0).max(1),
  maxAvgLeverage: z.number().positive(),
  /** Réussite à partir de laquelle un wallet est « quasi parfait » (aucune perte clôturée, ou presque)… */
  perfectWinRate: z.number().min(0).max(1).default(0.98),
  /** … et drawdown maximal toléré dans ce cas : au-delà, les pertes sont gardées en portefeuille, pas absentes. */
  maxDrawdownWhenPerfect: z.number().min(0).max(1).default(0.25),
});

const guardsSchema = z.object({
  /** Part maximale de la profondeur du carnet (côté exécution, à ±depthBand du prix moyen) qu'une augmentation peut prendre. */
  liquidityShare: z.number().min(0).max(1).default(0.1),
  depthBand: z.number().positive().max(0.1).default(0.01),
  /** Part maximale de l'exposition maximale (maxLeverage × équité) sur une seule crypto. */
  coinShare: z.number().min(0).max(1).default(0.3),
  /** Un trader est mis de côté jusqu'au lendemain s'il perd cette part de son compte perps dans la journée… */
  traderMaxDayDrop: z.number().min(0).max(1).default(0.25),
  /** … ou si son levier effectif (exposition ÷ compte perps) dépasse cette valeur. */
  traderMaxLeverage: z.number().positive().default(15),
  /** Exposition nette maximale (|longs − shorts| ÷ équité) ; absente = pas de plafond. Réduit le côté dominant des cibles. */
  maxNetLeverage: z.number().positive().optional(),
});

const supervisorSchema = z.object({
  mode: z.enum(['observation', 'actif', 'off']).default('observation'),
  claudePath: z.string().min(1).default('~/.local/bin/claude'),
  model: z.string().min(1).default('haiku'),
  /** Consulté à l'ouverture d'une crypto, ou sur une augmentation d'au moins ce montant. */
  minOrderUsd: nonNeg.default(1000),
  /** Durée de validité d'un avis pour une crypto et un sens. */
  verdictTtlMs: z.number().int().positive().default(1_800_000),
  timeoutMs: z.number().int().positive().default(30_000),
  /** Mode actif : attente maximale de l'avis, qui sert aussi de délai d'appel. */
  activeWaitMs: z.number().int().positive().default(20_000),
  maxPerHour: z.number().int().min(0).default(30),
  maxPerDay: z.number().int().min(0).default(300),
  failuresBeforePause: z.number().int().positive().default(3),
  pauseMs: z.number().int().positive().default(900_000),
});

const boundSchema = z.object({ min: z.number(), max: z.number() })
  .refine((b) => b.min <= b.max, { message: 'borne min supérieure à la borne max' });

/** Bornes d'un réglage de la veille, avec leur plafond dur : une faute de frappe du YAML (4 au lieu de 0.4) ne doit pas ouvrir 400 %. */
const limitedBound = (name: string, lo: number, hi: number, loOpen = false) => boundSchema.refine(
  (b) => (loOpen ? b.min > lo : b.min >= lo) && b.max <= hi,
  { message: `bornes de ${name} hors de ${loOpen ? ']' : '['}${lo}, ${hi}]` },
);

const watchSchema = z.object({
  mode: z.enum(['observation', 'actif', 'off']).default('observation'),
  claudePath: z.string().min(1).default('~/.local/bin/claude'),
  /** Agent qui observe et propose. */
  modelWatch: z.string().min(1).default('haiku'),
  /** Agent qui valide ou refuse chaque proposition. */
  modelValidator: z.string().min(1).default('opus'),
  walletIntervalMs: z.number().int().positive().default(900_000),
  /** Heure de Paris à partir de laquelle la revue quotidienne des réglages a lieu. */
  settingsHour: z.number().int().min(0).max(23).default(1),
  /** Traders mis de côté en même temps (règles fixes comprises) au-delà desquels l'agent n'en écarte plus. */
  maxSidelined: z.number().int().min(0).default(3),
  overrideTtlDays: z.number().positive().default(7),
  opusPerDay: z.number().int().min(0).default(10),
  timeoutMs: z.number().int().positive().default(60_000),
  failuresBeforePause: z.number().int().positive().default(3),
  pauseMs: z.number().int().positive().default(900_000),
  /** Bornes des quatre réglages que l'agent peut modifier : relues par le code, jamais prises d'une réponse. */
  bounds: z.object({
    coinShare: limitedBound('coinShare', 0, 1).default({ min: 0.2, max: 0.4 }),
    liquidityShare: limitedBound('liquidityShare', 0, 1).default({ min: 0.05, max: 0.15 }),
    traderMaxDayDrop: limitedBound('traderMaxDayDrop', 0, 1).default({ min: 0.15, max: 0.35 }),
    traderMaxLeverage: limitedBound('traderMaxLeverage', 0, 50, true).default({ min: 8, max: 20 }),
  }).default({
    coinShare: { min: 0.2, max: 0.4 }, liquidityShare: { min: 0.05, max: 0.15 },
    traderMaxDayDrop: { min: 0.15, max: 0.35 }, traderMaxLeverage: { min: 8, max: 20 },
  }),
});

export const copySchema = z.object({
  enabled: z.boolean().default(true),
  startingCapital: z.number().positive().default(10_000),
  traders: z.number().int().positive().default(10),
  maxLeverage: z.number().positive().default(5),
  /**
   * Multiplie la part de chaque trader (équité × multiplicateur ÷ nombre de traders) : 1 = proportionnel à l'équité, 2 = deux fois
   * plus d'exposition que les traders, dans la limite de `maxLeverage`. Sans lui, monter `maxLeverage` ne change presque rien.
   */
  leverageMultiplier: z.number().positive().default(1),
  dailyStopPct: z.number().min(0).max(1).default(0.05),
  feeRate: z.number().min(0).default(0.00045),
  minOrderUsd: nonNeg.default(10),
  rebalanceBand: z.number().min(0).max(1).default(0.05),
  rebalanceIntervalMs: z.number().int().positive().default(30_000),
  /**
   * Un trader qui quitte le top 10 garde ses copies en cours (sans nouvelle ouverture ni augmentation) jusqu'à ce qu'il les ait
   * réduites à zéro, au lieu de les voir soldées d'un coup. Les garde-fous restent actifs sur lui.
   */
  softExit: z.boolean().default(false),
  /** Durée maximale d'une sortie douce, en jours : au-delà, les copies restantes du trader sont soldées. */
  softExitMaxDays: z.number().positive().default(3),
  guards: guardsSchema.default(guardsSchema.parse({})),
  supervisor: supervisorSchema.default(supervisorSchema.parse({})),
  watch: watchSchema.default(watchSchema.parse({})),
  /** Comptes de démonstration supplémentaires, chacun dans sa base `data/copy-<id>.db`. */
  extraAccounts: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    label: z.string().min(1),
    startingCapital: z.number().positive(),
    /** Garde-fous propres au compte, en plus de ceux du compte principal (aujourd'hui : plafond d'exposition nette). */
    guards: z.object({ maxNetLeverage: z.number().positive().optional() }).optional(),
    /** Niveau de risque propre au compte (levier, stop journalier, garde-fous) : chaque champ absent hérite du compte principal. */
    risk: z.object({
      leverageMultiplier: z.number().positive().optional(),
      maxLeverage: z.number().positive().optional(),
      dailyStopPct: z.number().min(0).max(1).optional(),
      coinShare: z.number().min(0).max(1).optional(),
      traderMaxDayDrop: z.number().min(0).max(1).optional(),
      traderMaxLeverage: z.number().positive().optional(),
    }).optional(),
    /** Agent superviseur du compte : coupé par défaut ; `minOrderUsd` hérite du compte principal. */
    supervisor: z.object({
      mode: z.enum(['observation', 'actif', 'off']).default('off'),
      minOrderUsd: nonNeg.optional(),
    }).default({ mode: 'off' }),
    /** Agent de veille du compte : coupé par défaut ; le reste des réglages vient de `copy.watch`. */
    watch: z.object({
      mode: z.enum(['observation', 'actif', 'off']).default('off'),
    }).default({ mode: 'off' }),
    /**
     * Compte réel Hyperliquid : `off` (compte non créé), `blanc` (ordres calculés et notés, jamais envoyés)
     * ou `reel` ; plafond par ordre pour la partie qui ouvre, glissement maximal accepté.
     */
    live: z.object({
      mode: z.enum(['off', 'blanc', 'reel']).default('off'),
      /** `testnet` : ordres envoyés au réseau de test d'Hyperliquid (faux USDC), avec sa propre clé d'API. */
      network: z.enum(['mainnet', 'testnet']).default('mainnet'),
      maxOrderUsd: z.number().positive().default(25),
      maxSlippage: z.number().positive().max(0.05).default(0.01),
    }).optional(),
  })).refine((a) => new Set(a.map((x) => x.id)).size === a.length, { message: 'identifiant de compte en double' }).default([]),
});

export const configSchema = z.object({
  candidatePoolSize: z.number().int().positive(),
  trackedCount: z.number().int().positive(),
  websocketCount: z.number().int().min(0).max(10),
  analysis: z.object({ windowDays: z.number().positive(), maxFillPages: z.number().int().positive() }),
  filters: filtersSchema,
  weights: weightsSchema,
  alerts: z.object({
    minNotionalUsd: nonNeg,
    sizeChangeThreshold: z.number().positive(),
    aggregationWindowMs: z.number().int().min(0),
    /** Au plus une alerte de renforcement / allègement par wallet et crypto sur cette durée. */
    cooldownMinutes: z.number().min(0).default(15),
    /** Variation minimale de la position (fraction) pour alerter d'un renforcement / allègement. */
    adjustMinChange: z.number().min(0).default(0),
  }),
  polling: z.object({ targetIntervalMs: z.number().int().positive() }),
  rateLimit: z.object({ weightPerMinute: z.number().positive() }),
  server: z.object({ port: z.number().int().min(0), dashboardUrl: z.string().url() }),
  /** Validation statistique du score (`pnpm score:report`). */
  validation: z.object({
    /** Variantes du score (filtres, poids) essayées avant de garder celle-ci : plus il y en a, plus le meilleur résultat est dû au hasard. */
    trials: z.number().int().min(1).default(1),
  }).default({ trials: 1 }),
  copy: copySchema.default(copySchema.parse({})),
}).superRefine((cfg, ctx) => {
  // La valeur du dépôt de chaque réglage que la veille peut modifier doit être dans ses bornes (seulement si une veille est allumée).
  const { copy } = cfg;
  const watching = copy.watch.mode !== 'off' || copy.extraAccounts.some((a) => a.live === undefined && a.watch.mode !== 'off');
  if (!watching) return;
  for (const setting of ['coinShare', 'liquidityShare', 'traderMaxDayDrop', 'traderMaxLeverage'] as const) {
    const v = copy.guards[setting];
    const b = copy.watch.bounds[setting];
    if (v < b.min || v > b.max) {
      ctx.addIssue({
        code: 'custom', path: ['copy', 'guards', setting],
        message: `copy.guards.${setting} (${v}) est hors des bornes de la veille (${b.min} à ${b.max}) : corriger la valeur ou les bornes`,
      });
    }
  }
});

export type Config = z.infer<typeof configSchema>;
export type Weights = z.infer<typeof weightsSchema>;
export type Filters = z.infer<typeof filtersSchema>;
export type CopyConfig = z.infer<typeof copySchema>;
export type ExtraAccount = CopyConfig['extraAccounts'][number];

/** Réglages effectifs d'un compte supplémentaire : ceux du compte principal, avec son capital et son agent. */
export function accountCopyConfig(copy: CopyConfig, a: ExtraAccount): CopyConfig {
  const r = a.risk ?? {};
  const guards = {
    ...copy.guards,
    ...(a.guards?.maxNetLeverage === undefined ? {} : { maxNetLeverage: a.guards.maxNetLeverage }),
    ...(r.coinShare === undefined ? {} : { coinShare: r.coinShare }),
    ...(r.traderMaxDayDrop === undefined ? {} : { traderMaxDayDrop: r.traderMaxDayDrop }),
    ...(r.traderMaxLeverage === undefined ? {} : { traderMaxLeverage: r.traderMaxLeverage }),
  };
  return {
    ...copy,
    startingCapital: a.startingCapital,
    leverageMultiplier: r.leverageMultiplier ?? copy.leverageMultiplier,
    maxLeverage: r.maxLeverage ?? copy.maxLeverage,
    dailyStopPct: r.dailyStopPct ?? copy.dailyStopPct,
    guards,
    supervisor: { ...copy.supervisor, mode: a.supervisor.mode, minOrderUsd: a.supervisor.minOrderUsd ?? copy.supervisor.minOrderUsd },
    watch: { ...copy.watch, mode: a.watch.mode },
  };
}
export type GuardsConfig = z.infer<typeof guardsSchema>;
export type SupervisorConfig = z.infer<typeof supervisorSchema>;
export type WatchConfig = z.infer<typeof watchSchema>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Fusionne `over` dans `base` : les objets se fusionnent clé à clé, tout le reste (listes comprises) est remplacé. */
export function mergeConfig(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? mergeConfig(base[k], v) : v;
  return out;
}

/**
 * Charge la configuration. Un fichier voisin `<nom>.local.yaml` (ex. `scoring.local.yaml`, ignoré par git)
 * est fusionné par-dessus : réglages propres à la machine, sans toucher à ceux du dépôt.
 */
export function loadConfig(path: string, opts: { local?: boolean } = {}): Config {
  let raw: unknown = parse(readFileSync(path, 'utf8'));
  const local = path.replace(/\.ya?ml$/, '.local$&');
  if (opts.local !== false && local !== path && existsSync(local)) raw = mergeConfig(raw, parse(readFileSync(local, 'utf8')) ?? {});
  return configSchema.parse(raw);
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Chemins (`alerts.minNotionalUsd`…) des réglages que le fichier local CHANGE ; une liste est comptée comme une seule clé. */
function leafPaths(base: unknown, over: unknown, prefix = ''): string[] {
  if (!isPlainObject(over)) return prefix && !sameValue(base, over) ? [prefix] : [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(over)) {
    const path = prefix ? `${prefix}.${k}` : k;
    const b = isPlainObject(base) ? base[k] : undefined;
    if (isPlainObject(v) && isPlainObject(b)) out.push(...leafPaths(b, v, path));
    else if (!sameValue(b, v)) out.push(path);
  }
  return out;
}

export interface LocalOverrides {
  /** Nom du fichier local lu (vide si aucun). */
  file: string;
  /** Réglages que le fichier local change (vide : aucun fichier local, ou valeurs identiques à celles du dépôt). */
  keys: string[];
  /** Comptes de `copy.extraAccounts` du dépôt qui n'existent plus à cause d'une liste locale qui les omet. */
  droppedAccounts: string[];
  /** Comptes qui gardent leur identifiant mais dont la définition (capital, garde-fous, agent, `live`…) change. */
  changedAccounts: string[];
}

/** Ce que `<nom>.local.yaml` change par rapport au fichier du dépôt, pour le journaliser et l'auditer. */
export function localOverrides(path: string): LocalOverrides {
  const none: LocalOverrides = { file: '', keys: [], droppedAccounts: [], changedAccounts: [] };
  const local = path.replace(/\.ya?ml$/, '.local$&');
  if (local === path || !existsSync(local)) return none;
  const base = parse(readFileSync(path, 'utf8')) as unknown;
  const over = (parse(readFileSync(local, 'utf8')) ?? {}) as unknown;
  const accounts = (cfg: unknown): Map<string, unknown> => {
    const list = isPlainObject(cfg) && isPlainObject(cfg.copy) ? cfg.copy.extraAccounts : undefined;
    return new Map(Array.isArray(list) ? list.filter(isPlainObject).map((a) => [String(a.id), a] as const) : []);
  };
  const before = accounts(base);
  const after = accounts(mergeConfig(base, over));
  return {
    file: local.slice(Math.max(local.lastIndexOf('/'), local.lastIndexOf('\\')) + 1),
    keys: leafPaths(base, over),
    droppedAccounts: [...before.keys()].filter((id) => !after.has(id)),
    changedAccounts: [...before.keys()].filter((id) => after.has(id) && !sameValue(before.get(id), after.get(id))),
  };
}

/** Une ligne lisible, ou null s'il n'y a rien à signaler. */
export function describeLocalOverrides(o: LocalOverrides): string | null {
  if (o.keys.length === 0) return null;
  const quote = (ids: string[]) => ids.map((i) => `« ${i} »`).join(', ');
  const dropped = o.droppedAccounts.length > 0
    ? ` ATTENTION : la liste locale remplace celle du dépôt, les comptes ${quote(o.droppedAccounts)} n'existent plus.` : '';
  const changed = o.changedAccounts.length > 0
    ? ` ATTENTION : la définition des comptes ${quote(o.changedAccounts)} diffère de celle du dépôt (capital, garde-fous, agent, mode réel…).` : '';
  return `réglages locaux (${o.file || 'fichier local'}) : ${o.keys.join(', ')}.${dropped}${changed}`;
}
