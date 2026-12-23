import type { CopyConfig, GuardsConfig } from '@copyledger/core/config';
import {
  CopyAccount, bookDepthSz, bookDepthUsd, bookMid, buildAdvicePrompt, capExposure, capNet, capPerCoin, computeTargets, initialCopyState, parisDay, planOrders,
  reportedMode, simulateMarketOrder, splitOrder, summarizeAdvice, summarizeWatch, truncSz,
  copiedPositions, type CopiedTrader, type JournalKind, type LiveSnapshot, type PlannedOrder, type Target, type Valuation,
} from '@copyledger/core/copy';
import {
  getCopyMeta, getPositions, insertCopyEquity, insertCopyFunding, insertCopyJournal, insertCopyOrder,
  latestCopyJournal, listAdviceBetween, listCopyOrdersSince, listWatchBetween, loadCopyState, saveCopyLive, saveCopyState, setCopyMeta, sumCopyFundingBetween, type Db,
} from '@copyledger/core/db';
import { dec1, formatMoney, shortAddr } from '@copyledger/core/format';
import type { AssetCtx, Book, MarketInfo, Metrics, WalletRow } from '@copyledger/core/types';
import type { Alert } from './alerts';
import type { RunClaude } from './claude-runner';
import type { CopyContext } from './copy-context';
import { SoftExits } from './copy-exits';
import { clock, copyLink, formatCopyReport, formatGap, formatSz, parisDayBounds, signedPct1, type CopyAccountLabel } from './copy-format';
import { LagTracker } from './copy-lag';
import { LiveAccount, type LiveDeps } from './copy-live';
import { Sidelines } from './copy-sidelines';
import { CopyWatchHost } from './copy-watch-host';
import { emptyShortGaps, noteGap, SHORT_GAP_MIN_MS, type ShortGapState } from './short-gaps';
import { Supervisor } from './supervisor';
import { WatchAgent, type WatchHost } from './watch';

const HOUR = 3_600_000;
const TICK_MS = 10_000;
const EQUITY_POINT_MS = 60_000;
/** Au démarrage, on attend les relevés frais des traders copiés au plus 2 minutes avant d'ordonner. */
const STARTUP_WAIT_MS = 120_000;
/** Après un arrêt d'au moins `LONG_GAP_MS`, les positions gardées en base sont trop anciennes pour s'y fier : on attend plus longtemps le relevé frais. */
const LONG_GAP_STARTUP_WAIT_MS = 600_000;
const LONG_GAP_MS = 3_600_000;
/** Prix plus vieux que cela : ni valorisation, ni ordre (réseau coupé, Mac éveillé). */
const PRICE_STALE_MS = 60_000;

/** Contexte d'un rééquilibrage, transmis à `execute` pour limiter la partie qui ouvre ou augmente. */
export interface ExecContext {
  v: Valuation;
  marks: Record<string, number>;
  markets: Record<string, MarketInfo>;
  ctxs: Record<string, AssetCtx>;
}

type Markets = { markets: Record<string, MarketInfo>; ctxs: Record<string, AssetCtx> };

export interface CopyServiceDeps {
  /** Base commune : positions des traders suivis. */
  db: Db;
  /** Base des tables `copy_*` de ce compte, avis de l'agent compris (défaut : `db`). */
  store?: Db;
  /** Compte supplémentaire étiqueté (absent pour le compte principal). */
  account?: CopyAccountLabel;
  cfg: CopyConfig;
  fetchMids: () => Promise<Record<string, number>>;
  fetchBook: (coin: string) => Promise<Book>;
  fetchMarkets: () => Promise<Markets>;
  /** Gain réel d'un trader depuis `since`, hors dépôts et retraits (absent : la perte du jour est lue sur la valeur brute). */
  fetchDayPnl?: (address: string, since: number) => Promise<number | null>;
  dispatch: (a: Alert) => Promise<boolean>;
  dashboardUrl: string;
  log: (m: string) => void;
  now?: () => number;
  priceTtlMs?: number;
  runClaude?: RunClaude;
  /** Agent de veille : lanceur de l'agent qui propose, et lanceur de l'agent qui valide. */
  runWatch?: RunClaude;
  runValidate?: RunClaude;
  /**
   * Compte réel : état synchronisé depuis Hyperliquid à chaque valorisation, ordres envoyés (`reel`)
   * ou seulement calculés et notés (`blanc`) ; ni funding ni liquidation simulés.
   */
  live?: LiveDeps;
}

/**
 * Copie du top 10 sur un compte : prix, cibles, garde-fous par ordre, exécution et valorisation. Les sorties douces, les mises de
 * côté, le compte réel, le retard et la veille ont chacun leur module `copy-*.ts`.
 */
export class CopyService {
  private account: CopyAccount;
  private readonly supervisor: Supervisor | null;
  private readonly watch: WatchAgent | null;
  private readonly now: () => number;
  private chain: Promise<void> = Promise.resolve();
  private readonly traders = new Map<string, CopiedTrader>();
  private readonly perpValues = new Map<string, number>();
  /** Au moins une lecture des prix a échoué depuis la dernière réussie. */
  private pricesFailed = false;
  private mids: { at: number; prices: Record<string, number> } | null = null;
  private markets: { at: number; data: Markets } | null = null;
  private targets = new Map<string, Target>();
  private capFactor = 1;
  private readonly metrics = new Map<string, Metrics>();
  private readonly journaled = new Map<string, number>(); // clé → dernière ligne au journal
  private topKnown = false;
  private readonly lag: LagTracker;
  private readonly sidelines: Sidelines;
  private readonly exits: SoftExits;
  /** Compte réel ; null sur une démo. */
  private readonly live: LiveAccount | null;
  private rebalanceQueued = false;
  private startedAt: number;
  private startupDone = false;
  private startupWaitMs = STARTUP_WAIT_MS;
  private lastTickAt: number;
  private readonly freshValues = new Set<string>();
  private readonly freshPositions = new Set<string>();
  private lastRebalance = -Infinity;
  private lastEquityPoint = -Infinity;
  /** Dernière valorisation réussie (photo live), pour mesurer les trous courts ; null : aucune encore. */
  private lastValuedAt: number | null;
  private shortGaps: ShortGapState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly store: Db;

  constructor(private readonly deps: CopyServiceDeps) {
    this.store = deps.store ?? deps.db;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.lastTickAt = this.startedAt;
    const saved = loadCopyState(this.store);
    this.account = new CopyAccount(saved ?? initialCopyState(deps.cfg.startingCapital));
    if (!saved) saveCopyState(this.store, this.account.state());
    const stoppedMs = this.stoppedFor();
    this.lastValuedAt = this.savedLiveTime();
    this.shortGaps = readShortGaps(this.store);
    this.startupWaitMs = stoppedMs >= LONG_GAP_MS ? LONG_GAP_STARTUP_WAIT_MS : STARTUP_WAIT_MS;
    if (this.startupWaitMs === LONG_GAP_STARTUP_WAIT_MS) {
      deps.log(`copie : arrêtée depuis plus d'une heure, attente de relevés frais portée à ${LONG_GAP_STARTUP_WAIT_MS / 60_000} min avant tout ordre`);
      this.notifyResume(stoppedMs);
    }
    const ctx: CopyContext = {
      store: this.store, cfg: deps.cfg, now: this.now, log: deps.log,
      journal: (kind, message) => this.journal(kind, message),
      journalHourly: (key, kind, message) => this.journalHourly(key, kind, message),
      notify: (a) => this.notify(a),
    };
    this.lag = new LagTracker(deps.cfg.rebalanceBand);
    this.sidelines = new Sidelines(ctx, () => this.guards(), deps.fetchDayPnl);
    this.exits = new SoftExits(ctx);
    this.live = deps.live ? new LiveAccount(ctx, deps.live, deps.dashboardUrl, deps.account) : null;
    this.supervisor = deps.runClaude && deps.cfg.supervisor.mode !== 'off'
      ? new Supervisor({
        db: this.store, cfg: deps.cfg.supervisor, run: deps.runClaude, now: this.now, log: deps.log,
        journal: (kind, message) => this.journal(kind, message), onVerdict: () => this.requestRebalance(),
      })
      : null;
    // Jamais sur un compte réel (live) : la veille ne s'applique qu'aux comptes de démonstration.
    this.watch = deps.runWatch && deps.runValidate && !deps.live && deps.cfg.watch.mode !== 'off'
      ? new WatchAgent({
        db: this.store, cfg: deps.cfg.watch, host: this.watchHost(), runWatch: deps.runWatch, runValidate: deps.runValidate,
        journal: (kind, message) => this.journal(kind, message), notify: (a) => this.notify(a),
        link: copyLink(deps.dashboardUrl, deps.account), label: deps.account?.label ?? 'principal',
        now: this.now, log: deps.log,
      })
      : null;
  }

  get watchEnabled(): boolean {
    return this.watch !== null;
  }

  /** Identifiant du compte (null : compte principal). */
  get accountId(): string | null {
    return this.deps.account?.id ?? null;
  }

  cancelWatch(id: number): { ok: true } | { ok: false; error: string } {
    return this.watch ? this.watch.cancel(id) : { ok: false, error: 'veille inactive' };
  }

  /** Classement courant : les rangs 1 à `traders` sont copiés. */
  setTop(rows: WalletRow[]): void {
    const top = rows.filter((r) => r.rank != null && r.rank <= this.deps.cfg.traders).sort((a, b) => a.rank! - b.rank!);
    const next = new Map<string, CopiedTrader>();
    for (const r of top) {
      if (r.metrics) this.metrics.set(r.address, r.metrics);
      const prev = this.traders.get(r.address);
      next.set(r.address, {
        address: r.address,
        rank: r.rank!,
        accountValue: this.perpValues.get(r.address) ?? r.metrics?.accountValue ?? 0,
        positions: prev?.positions ?? getPositions(this.deps.db, r.address).map((p) => ({ coin: p.coin, szi: p.szi })),
      });
      this.exits.cancel(r.address, r.rank!);
    }
    // Sortie douce : les traders déjà en sortie (restaurés après un redémarrage compris) restent copiés sur leurs plafonds.
    for (const [a, r] of this.exits.entries()) {
      if (next.has(a)) continue;
      const prev = this.traders.get(a);
      next.set(a, {
        address: a, rank: r.rank, exitCaps: r.caps, exitRatio: r.ratio,
        accountValue: this.perpValues.get(a) ?? prev?.accountValue ?? r.value ?? 0, // r.value : dernière valeur connue avant un redémarrage
        positions: prev?.positions ?? getPositions(this.deps.db, a).map((p) => ({ coin: p.coin, szi: p.szi })),
      });
    }
    if (this.topKnown) {
      for (const [a, t] of next) if (!this.traders.has(a)) this.journal('top10', `Entrée de #${t.rank} ${shortAddr(a)} dans la copie`);
    }
    for (const [a, t] of this.traders) {
      if (next.has(a)) continue;
      // Un trader déjà mis de côté aujourd'hui (copies soldées) sort pour de bon : la levée de la mise de côté, demain,
      // ne doit pas rouvrir ses positions sous un plafond de sortie douce.
      const sidelinedToday = !!this.sidelines.today()[a];
      const exiting = sidelinedToday ? null : this.exits.begin(t);
      if (exiting) next.set(a, exiting);
      else if (this.topKnown) {
        this.journal('top10', `Sortie de ${shortAddr(a)} (était #${t.rank}) : ses copies sont soldées`);
      }
    }
    this.exits.save();
    this.traders.clear();
    for (const [a, t] of next) this.traders.set(a, t);
    this.topKnown = true;
    this.requestRebalance();
  }

  /** Traders sortis du top 10 dont les copies en cours sont conservées : leurs positions doivent rester suivies. */
  retiringAddresses(): string[] {
    return this.exits.entries().map(([a]) => a);
  }

  /** Valeur du compte perps lue avec les positions du trader. */
  onAccountValue(address: string, accountValue: number | null): void {
    if (accountValue == null || !(accountValue > 0)) return;
    this.perpValues.set(address, accountValue);
    this.freshValues.add(address);
    const t = this.traders.get(address);
    if (t) t.accountValue = accountValue;
    this.exits.noteValue(address, accountValue);
    this.sidelines.noteValue(address, accountValue);
  }

  /** Relevé complet des positions d'un wallet suivi. */
  onPositions(address: string, positions: { coin: string; szi: number }[]): void {
    const t = this.traders.get(address);
    if (!t) return;
    // La cible peut dériver sans le trader (valeur de son compte, notre équité) : ces ajustements ne doivent pas être
    // rattachés à un ancien fill. Seul un changement de taille assez grand (`noteMove`) est un vrai mouvement.
    const before = new Map(t.positions.map((p) => [p.coin, p.szi]));
    const after = new Map(positions.filter((p) => p.szi !== 0).map((p) => [p.coin, p.szi]));
    for (const coin of new Set([...before.keys(), ...after.keys()])) {
      this.lag.noteMove(`${address}|${coin}`, before.get(coin) ?? 0, after.get(coin) ?? 0);
    }
    t.positions = positions.map((p) => ({ coin: p.coin, szi: p.szi }));
    this.freshPositions.add(address);
    this.exits.lowerCaps(t, positions);
    if (t.exitCaps && copiedPositions(t).length === 0) {
      // Il a fermé tout ce que nous copiions : fin de sa sortie douce.
      this.traders.delete(address);
      this.exits.drop(address);
      this.journal('top10', `${shortAddr(address)} (ex-#${t.rank - this.deps.cfg.traders}) n'a plus aucune position copiée : sortie terminée`);
    }
    this.requestRebalance();
  }

  /** Fill d'un trader reçu en WebSocket. */
  onFill(address: string, coin: string, time: number): void {
    if (this.traders.has(address)) this.lag.noteFill(address, coin, time);
  }

  start(): void {
    this.startedAt = this.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.exits.saveCopied();
    this.supervisor?.stop();
    this.watch?.stop();
  }

  async idle(): Promise<void> {
    await this.chain;
    if (!this.supervisor && !this.watch) return;
    await this.supervisor?.idle();
    await this.watch?.idle();
    await this.chain; // le rééquilibrage demandé par l'avis ou par la veille
  }

  /** Toutes les 10 s : funding, valorisation, liquidation, jour, photo live ; rééquilibrage toutes les 30 s. */
  tick(): void {
    this.resumeAfterSleep();
    // Hors de la file (donc hors du catch d'`enqueue`) : une exception de la veille ne doit jamais retenir la valorisation,
    // ni sortir du minuteur et faire tomber le worker, qui porte aussi les comptes réel et testnet.
    try {
      this.watch?.tick();
    } catch (err) {
      this.deps.log(`copie : veille (tick) : ${(err as Error).message}`);
    }
    this.enqueue('valorisation', () => this.valuate());
    if (this.now() - this.lastRebalance >= this.deps.cfg.rebalanceIntervalMs) this.requestRebalance();
  }

  /**
   * Mac sorti d'une longue veille : le processus reprend sans redémarrer, avec en mémoire des positions de traders d'avant la veille.
   * On rejoue l'attente de démarrage : plus d'ordre tant que chaque trader n'a pas eu de relevé frais (ou après le délai long).
   */
  private resumeAfterSleep(): void {
    const now = this.now();
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap >= SHORT_GAP_MIN_MS) this.awaitFresh(gap, 'de veille');
  }

  /** Après un trou d'au moins 10 min (Mac en veille ou réseau coupé) : plus d'ordre avant des relevés frais des traders. */
  private awaitFresh(gap: number, cause: string): void {
    const now = this.now();
    this.lastTickAt = now; // le même trou ne doit pas être repris une seconde fois par le tick
    // À partir de 10 min, les positions de traders gardées en mémoire peuvent être périmées : même attente qu'au démarrage
    // (2 min), portée à 10 min dès une heure d'arrêt, où l'alerte de reprise prévient aussi.
    const long = gap >= LONG_GAP_MS;
    const waitMs = long ? LONG_GAP_STARTUP_WAIT_MS : STARTUP_WAIT_MS;
    this.startupDone = false;
    this.startedAt = now;
    this.startupWaitMs = waitMs;
    this.freshValues.clear();
    this.freshPositions.clear();
    this.deps.log(`copie : reprise après ${Math.round(gap / 60_000)} min ${cause}, attente de relevés frais portée à ${waitMs / 60_000} min avant tout ordre`);
    if (long) this.notifyResume(gap);
  }

  /**
   * Une alerte pour tout le service quand il repart après un trou d'au moins une heure (arrêt, redémarrage ou veille du Mac) :
   * les démos étaient figées, les courbes et les mesures des agents ont un trou. Seul le compte principal l'envoie, pour ne pas la tripler.
   */
  private notifyResume(gapMs: number): void {
    if (this.deps.account) return;
    this.notify({
      title: `⏸️ CopyLedger reparti après ${formatGap(gapMs)} d'arrêt`,
      body: `Les démos étaient figées (Mac en veille, service arrêté ou réseau coupé) : aucun ordre avant des relevés frais, ${LONG_GAP_STARTUP_WAIT_MS / 60_000} min au plus. `
        + `Les courbes et les mesures des agents ont un trou. → ${copyLink(this.deps.dashboardUrl)}`,
      priority: 'default',
    });
  }

  private enqueue(label: string, job: () => Promise<void>): void {
    this.chain = this.chain.then(job).catch((err) => this.deps.log(`copie (${label}) : ${(err as Error).message}`));
  }

  private requestRebalance(): void {
    if (this.rebalanceQueued) return;
    this.rebalanceQueued = true;
    this.enqueue('rééquilibrage', async () => {
      this.rebalanceQueued = false;
      await this.rebalance();
    });
  }

  private journal(kind: JournalKind, message: string): void {
    insertCopyJournal(this.store, { time: this.now(), kind, message });
  }

  /** Une ligne au journal par heure au plus, par clé. */
  private journalHourly(key: string, kind: JournalKind, message: string): void {
    const now = this.now();
    if (now - (this.journaled.get(key) ?? -Infinity) < HOUR) return;
    this.journaled.set(key, now);
    this.journal(kind, message);
  }

  /** Garde-fous en vigueur : la config, avec les surcharges de la veille (actif seulement ; la veille ne rend que celles qui sont dans les bornes actuelles). */
  private guards(): GuardsConfig {
    const o = this.watch?.overrides(this.now());
    return o && Object.keys(o).length > 0 ? { ...this.deps.cfg.guards, ...o } : this.deps.cfg.guards;
  }

  private async prices(): Promise<Record<string, number>> {
    const ttl = this.deps.priceTtlMs ?? 2000;
    const now = this.now();
    if (!this.mids || ttl === 0 || now - this.mids.at > ttl) {
      try {
        const prices = await this.deps.fetchMids();
        const gap = this.mids ? now - this.mids.at : 0;
        this.mids = { at: now, prices };
        // Réseau revenu, Mac resté éveillé : les positions des traders datent d'avant la coupure (une veille est vue par le tick).
        const failed = this.pricesFailed;
        this.pricesFailed = false;
        if (failed && gap >= SHORT_GAP_MIN_MS && now - this.startedAt >= SHORT_GAP_MIN_MS) this.awaitFresh(gap, 'sans prix');
      } catch (err) {
        this.deps.log(`copie : prix indisponibles (${(err as Error).message})`);
        this.pricesFailed = true;
        // Trop vieux, ils feraient croire à un compte à jour : ni photo, ni stop, ni ordre jusqu'au retour des prix.
        return this.mids && now - this.mids.at <= PRICE_STALE_MS ? this.mids.prices : {};
      }
    }
    return this.mids.prices;
  }

  private async marketInfo(force = false): Promise<Markets | null> {
    const now = this.now();
    if (force || !this.markets || now - this.markets.at > HOUR) {
      try {
        this.markets = { at: now, data: await this.deps.fetchMarkets() };
      } catch (err) {
        this.deps.log(`copie : marchés indisponibles (${(err as Error).message})`);
        if (force) return null;
      }
    }
    return this.markets?.data ?? null;
  }

  private belowDailyStop(equity: number): boolean {
    const today = this.account.state().today;
    return !!today && equity <= today.startEquity * (1 - this.deps.cfg.dailyStopPct);
  }

  /** Plus d'augmentation : stop journalier (verrouillé jusqu'au lendemain) ou liquidation du jour / en cours. */
  private isStopped(equity: number): boolean {
    const today = this.account.state().today;
    if (!today) return false;
    const meta = (k: string) => getCopyMeta(this.store, k);
    return meta('stopDay') === today.day || meta('liquidatedDay') === today.day
      || meta('liquidating') === '1' || this.belowDailyStop(equity);
  }

  private noteStop(equity: number): void {
    const today = this.account.state().today;
    if (!today || !this.belowDailyStop(equity) || getCopyMeta(this.store, 'stopDay') === today.day) return;
    setCopyMeta(this.store, 'stopDay', today.day);
    this.journal('stop', `Stop journalier : équité ${formatMoney(equity)}, plus d'augmentation de position jusqu'à demain`);
    if (getCopyMeta(this.store, 'liquidatedDay') === today.day) return; // l'alerte de liquidation a déjà prévenu
    this.notify({
      title: `🛑 Stop journalier${this.deps.account ? ` · ${this.deps.account.label}` : ''} : ${signedPct1(equity / today.startEquity - 1)}`,
      body: `Équité ${formatMoney(equity)} : plus d'augmentation de position jusqu'à demain, les réductions restent suivies. → ${copyLink(this.deps.dashboardUrl, this.deps.account)}`,
      priority: 'high',
      critical: true,
    });
  }

  /** Durée écoulée depuis la dernière photo live du compte (0 sans photo : premier démarrage). */
  private stoppedFor(): number {
    const at = this.savedLiveTime();
    return at === null ? 0 : Math.max(0, this.now() - at);
  }

  /** Heure de la dernière photo live enregistrée (dernière valorisation réussie), null si aucune. */
  private savedLiveTime(): number | null {
    try {
      const at = (JSON.parse(getCopyMeta(this.store, 'live') ?? 'null') as { time?: unknown } | null)?.time;
      return typeof at === 'number' ? at : null;
    } catch {
      return null;
    }
  }

  /**
   * Après chaque valorisation réussie : l'intervalle depuis la précédente est-il un trou court (10 min à 1 h) ? Quand ils
   * cumulent une heure sur 24 h, une alerte. Arrêts courts du service compris (la précédente peut dater d'avant le redémarrage).
   * Seul le compte principal compte et alerte, comme pour l'alerte de reprise : une seule alerte pour tout le service.
   */
  private noteValuation(now: number): void {
    const prev = this.lastValuedAt;
    this.lastValuedAt = now;
    if (this.deps.account || prev === null) return;
    const before = JSON.stringify(this.shortGaps);
    const { state, alert } = noteGap(this.shortGaps, now, now - prev);
    this.shortGaps = state;
    if (JSON.stringify(state) !== before) setCopyMeta(this.store, 'shortGaps', JSON.stringify(state));
    if (!alert) return;
    this.deps.log(`copie : ${alert.count} trous courts en 24 h, ${formatGap(alert.totalMs)} au total`);
    this.notify({
      title: `⚠️ CopyLedger : ${formatGap(alert.totalMs)} de trous en 24 h`,
      body: `${alert.count} trous de 10 min à 1 h (le plus long : ${formatGap(alert.longestMs)}) : Mac en veille (sur batterie ?) ou réseau coupé. `
        + `Pendant ces trous, ni copie ni garde-fous. → ${copyLink(this.deps.dashboardUrl)}`,
      priority: 'default',
    });
  }

  /** Au démarrage : pas d'ordre tant que chaque trader copié n'a pas eu de relevé frais (ou après le délai). */
  private startupReady(): boolean {
    if (this.startupDone) return true;
    const timedOut = this.now() - this.startedAt >= this.startupWaitMs;
    const allFresh = this.traders.size > 0
      && [...this.traders.keys()].every((a) => this.freshValues.has(a) && this.freshPositions.has(a));
    if (timedOut && !allFresh) this.deps.log(`copie : relevés des traders incomplets après ${this.startupWaitMs / 60_000} min, démarrage avec les valeurs de repli`);
    this.startupDone = timedOut || allFresh;
    return this.startupDone;
  }

  private async rebalance(): Promise<void> {
    this.lastRebalance = this.now();
    const [marks, info] = await Promise.all([this.prices(), this.marketInfo()]);
    if (!info || Object.keys(marks).length === 0) return;
    // Compte réel : rien (ni jour, ni stop, ni ordre) sur un état local qui n'a pas été synchronisé récemment.
    if (this.live && !this.live.fresh()) return;
    const v = this.account.valuation(marks, info.markets);
    this.rollDay(v.equity);
    this.noteStop(v.equity);
    if (!this.startupReady()) return;
    for (const a of this.exits.expire()) this.traders.delete(a);
    await this.sidelines.refreshDayPnl([...this.traders.values()]);
    // Copie figée : un relevé reçu pendant l'envoi des ordres ne doit pas passer pour une part déjà reprise.
    const live = this.sidelines.active(this.traders.values(), marks, (t) => {
      this.traders.delete(t.address);
      this.exits.drop(t.address);
      this.journal('top10', `${shortAddr(t.address)} (en sortie douce) quitte la copie : mis de côté`);
    });
    this.exits.freezeRatios(live, v.equity * this.deps.cfg.leverageMultiplier);
    const active = live.map((t) => ({ ...t, ...(t.exitCaps ? { exitCaps: { ...t.exitCaps } } : {}) }));
    const targets = computeTargets(active, v.equity * this.deps.cfg.leverageMultiplier, this.deps.cfg.traders);
    this.capFactor = capExposure(targets, marks, v.equity, this.deps.cfg.maxLeverage);
    const coinShare = this.guards().coinShare;
    const coinCap = coinShare * this.deps.cfg.maxLeverage * Math.max(0, v.equity);
    for (const coin of capPerCoin(targets, marks, coinCap)) {
      this.journalHourly(`coin|${coin}`, 'garde-fou', `${coin} : cible plafonnée à ${formatMoney(coinCap)} `
        + `(${Math.round(coinShare * 100)} % de l'exposition maximale)`);
    }
    const maxNet = this.deps.cfg.guards.maxNetLeverage;
    if (maxNet !== undefined) {
      const factor = capNet(targets, marks, maxNet * Math.max(0, v.equity));
      if (factor !== null) {
        this.journalHourly('net', 'garde-fou', `exposition nette plafonnée à ${dec1(maxNet)}× l'équité `
          + `(${formatMoney(maxNet * Math.max(0, v.equity))}) : côté dominant ramené à ${Math.round(factor * 100)} % de la cible`);
      }
    }
    this.targets = targets;
    this.live?.noteStartPositions(this.account.state().positions, targets);
    const orders = planOrders({
      targets, positions: this.account.state().positions, marks, markets: info.markets,
      minOrderUsd: this.deps.cfg.minOrderUsd, rebalanceBand: this.deps.cfg.rebalanceBand, stopped: this.isStopped(v.equity),
    });
    try {
      for (const o of this.live?.order(orders) ?? orders) await this.execute(o, { v, marks, markets: info.markets, ctxs: info.ctxs });
    } finally {
      this.live?.flushRefusals();
    }
    this.exits.noteCopied(active, {
      marks, markets: info.markets, equity: v.equity, positions: this.account.state().positions, targets: this.targets, capFactor: this.capFactor,
    });
  }

  private async execute(o: PlannedOrder, ctx?: ExecContext): Promise<void> {
    let book: Book;
    try {
      book = await this.deps.fetchBook(o.coin);
    } catch (err) {
      this.journal('erreur', `${o.coin} : carnet indisponible, ordre reporté (${(err as Error).message})`);
      return;
    }
    let sz = o.sz;
    if (ctx && o.reason !== 'liquidation') {
      const limited = this.limitIncrease(o, book, ctx);
      if (limited === null) return;
      sz = limited;
    }
    if (this.live) {
      const cur = this.account.state().positions.find((p) => p.coin === o.coin)?.szi ?? 0;
      const r = await this.live.execute(o.coin, sz, book, ctx?.markets[o.coin], cur);
      if (!r) return;
      const signed = Math.sign(sz) * r.sz;
      this.record(o, {
        sz: signed, avgPx: r.avgPx, midPx: r.mid, slippage: (r.avgPx - r.mid) * signed, fee: r.sz * r.avgPx * this.deps.cfg.feeRate,
      }, r.sz < Math.abs(sz) - 1e-12 ? `${o.coin} : ordre réel exécuté en partie, ${formatSz(r.sz)} sur ${formatSz(Math.abs(sz))}` : null);
      return;
    }
    const f = simulateMarketOrder(book, sz, this.deps.cfg.feeRate);
    if (!f) {
      this.journal('erreur', `${o.coin} : carnet vide, ordre reporté`);
      return;
    }
    this.record(o, f, f.partial ? `${o.coin} : carnet insuffisant, ${f.sz} exécuté sur ${sz}` : null);
  }

  /** Inscrit un ordre exécuté (simulé ou réel) : compte, retard, table des ordres ; `partial` : ligne au journal s'il est incomplet. */
  private record(o: PlannedOrder, f: { sz: number; avgPx: number; midPx: number; slippage: number; fee: number }, partial: string | null): void {
    const now = this.now();
    const realizedPnl = this.account.applyFill(o.coin, f.sz, f.avgPx, f.fee, now);
    const lagMs = this.lag.lagFor(o, now);
    this.store.transaction(() => {
      insertCopyOrder(this.store, {
        time: now, coin: o.coin, sz: f.sz, avgPx: f.avgPx, midPx: f.midPx, slippage: f.slippage, fee: f.fee,
        realizedPnl, reason: o.reason, contributors: o.contributors, lagMs,
      });
      saveCopyState(this.store, this.account.state());
      if (partial) this.journal('ordre', partial);
    });
  }

  /** Une alerte ne retient jamais la copie : un 429 de ntfy ou de Telegram peut durer plusieurs dizaines de secondes. */
  private notify(a: Alert): void {
    void this.deps.dispatch(a).catch(() => {});
  }

  /** Règles fixes, puis avis de l'agent (tâche 6), sur la partie qui ouvre ou augmente ; null : pas d'ordre maintenant. */
  private limitIncrease(o: PlannedOrder, book: Book, ctx: ExecContext): number | null {
    const cur = this.account.state().positions.find((p) => p.coin === o.coin)?.szi ?? 0;
    const { close, open } = splitOrder(cur, o.sz);
    const mid = bookMid(book);
    const market = ctx.markets[o.coin];
    if (open === 0 || mid === null || !market) return o.sz;
    const g = this.guards();
    // Les niveaux du carnet sont triés du meilleur prix au pire : la bande ±depthBand est un préfixe.
    const depth = bookDepthUsd(book, open > 0, mid, g.depthBand);
    const availableSz = bookDepthSz(book, open > 0, mid, g.depthBand);
    let openAbs = Math.abs(open);
    const liquidityMax = g.liquidityShare * availableSz;
    const liquidityBound = openAbs > liquidityMax;
    if (liquidityBound) openAbs = liquidityMax;
    // Marge libre : l'ouverture doit tenir dans l'équité moins la marge déjà prise (état courant, ordres
    // précédents du même rééquilibrage compris), la partie qui ferme libérant sa marge ; frais réservés.
    const lev = Math.max(1, market.maxLeverage);
    const live = this.account.valuation(ctx.marks, ctx.markets);
    const free = live.equity - live.margin + (Math.abs(close) * mid) / lev;
    const marginMax = Math.max(0, free) / (mid * (1 / lev + this.deps.cfg.feeRate));
    const marginBound = openAbs > marginMax;
    if (marginBound) openAbs = marginMax;
    // Compte réel : la partie qui ouvre ne dépasse jamais `maxOrderUsd` au prix médian.
    const liveCap = this.live ? this.live.maxOrderUsd / mid : Infinity;
    const liveCapBound = openAbs > liveCap;
    if (liveCapBound) openAbs = liveCap;
    const baseAbs = close === 0 ? Math.abs(cur) : 0;
    const gate = openAbs <= 0 ? { action: 'pass' as const } : this.supervisor?.gate({
      coin: o.coin, baseAbs, open: Math.sign(open) * openAbs, refPx: mid,
      prompt: () => this.advicePrompt(o.coin, baseAbs, Math.sign(open) * openAbs, book, mid, depth, ctx),
    }) ?? { action: 'pass' as const };
    if (gate.action === 'hold') openAbs = 0;
    else if (gate.action === 'limit') openAbs = Math.min(openAbs, gate.maxOpen);
    const liquidityOnly = liquidityBound && !marginBound && openAbs >= liquidityMax; // ni la marge ni l'agent n'ont limité davantage
    const marginOnly = marginBound && openAbs >= marginMax; // l'agent n'a pas limité davantage
    openAbs = truncSz(openAbs, market.szDecimals);
    const reduced = openAbs < Math.abs(open);
    const sz = Number((close + Math.sign(open) * openAbs).toFixed(market.szDecimals));
    const dropped = sz === 0 || (close === 0 && reduced && openAbs * mid < this.deps.cfg.minOrderUsd);
    if (marginOnly) {
      const opened = dropped ? 0 : openAbs;
      this.journalHourly(`marge|${o.coin}`, 'garde-fou', opened > 0
        ? `${o.coin} : marge libre insuffisante, ouverture ramenée à ${formatMoney(opened * mid)} (marge libre ${formatMoney(Math.max(0, free))})`
        : `${o.coin} : marge libre insuffisante, ouverture annulée (marge libre ${formatMoney(Math.max(0, free))})`);
    }
    if (dropped) return null;
    // Journalisé seulement si l'ordre part, avec le montant réellement ouvert (après troncature).
    if (liveCapBound && openAbs > 0 && this.live) {
      this.journalHourly(`plafond|${o.coin}`, 'garde-fou', `${o.coin} : ordre réel plafonné à ${formatMoney(this.live.maxOrderUsd)}`);
    }
    if (liquidityOnly && openAbs > 0) {
      this.journalHourly(`liq|${o.coin}`, 'garde-fou', `${o.coin} : augmentation ramenée à ${formatMoney(openAbs * mid)} `
        + `(${Math.round(g.liquidityShare * 100)} % de la quantité disponible dans le carnet à ±${dec1(g.depthBand * 100)} %)`);
    }
    return sz;
  }

  /** Résumé envoyé à l'agent pour juger une augmentation. */
  private advicePrompt(coin: string, baseAbs: number, open: number, book: Book, mid: number, depth: number, ctx: ExecContext): string {
    const { v } = ctx;
    const today = this.account.state().today;
    const traders = (this.targets.get(coin)?.contributors ?? []).map((c) => {
      const t = this.traders.get(c.address);
      const m = this.metrics.get(c.address);
      const exposure = t ? t.positions.reduce((s, p) => s + Math.abs(p.szi) * (ctx.marks[p.coin] ?? 0), 0) : 0;
      return {
        rank: c.rank, share: c.share, accountValue: t?.accountValue ?? 0,
        leverage: t && t.accountValue > 0 ? exposure / t.accountValue : null,
        roi30d: m?.roi30d ?? null, winRate: m?.winRate ?? null, maxDrawdown: m?.maxDrawdown ?? null,
      };
    });
    return buildAdvicePrompt({
      coin, side: open > 0 ? 'long' : 'short', orderUsd: Math.abs(open) * mid,
      positionBeforeUsd: baseAbs * mid, positionAfterUsd: (baseAbs + Math.abs(open)) * mid,
      equity: v.equity, exposure: v.exposure, marginLevel: v.margin > 0 ? (v.equity / v.margin) * 100 : null,
      dayPnlPct: today && today.startEquity > 0 ? v.equity / today.startEquity - 1 : null,
      fundingHourly: ctx.ctxs[coin]?.funding ?? null, depthUsd: depth,
      slippageUsd: simulateMarketOrder(book, open, this.deps.cfg.feeRate)?.slippage ?? 0,
      traders, journal: latestCopyJournal(this.store, 5).map((e) => `${clock(e.time)} ${e.message}`),
    });
  }

  private watchHost(): WatchHost {
    return new CopyWatchHost({
      store: this.store, cfg: this.deps.cfg, now: this.now, guards: () => this.guards(),
      traders: this.traders, metrics: this.metrics, sidelines: this.sidelines, lag: this.lag,
      topKnown: () => this.topKnown, marks: () => this.mids?.prices ?? null, markets: () => this.markets?.data.markets ?? null,
      equity: (marks, markets) => this.account.valuation(marks, markets).equity,
      capFactor: () => this.capFactor, requestRebalance: () => this.requestRebalance(),
    });
  }

  private rollDay(equity: number): void {
    if (this.account.rollDay(equity, this.now())) saveCopyState(this.store, this.account.state());
  }

  private async valuate(): Promise<void> {
    const now = this.now();
    const [marks, info] = await Promise.all([this.prices(), this.marketInfo()]);
    if (!info || Object.keys(marks).length === 0) this.live?.noteDown(now, 'prix ou marchés indisponibles');
    if (!info) return;
    if (Object.keys(marks).length === 0) {
      this.deps.log('copie : aucun prix disponible, valorisation ignorée');
      return;
    }
    let v: Valuation;
    if (this.live) {
      // Compte réel : Hyperliquid paie le funding et liquide ; on recopie son état.
      this.account = (await this.live.sync(this.account, marks, now)) ?? this.account;
      // Pas de synchro récente : l'état local n'est pas (ou plus) celui du compte réel ; ni point d'équité, ni
      // changement de jour, ni photo sur cet état périmé.
      if (!this.live.fresh()) return;
      v = this.account.valuation(marks, info.markets);
    } else {
      await this.applyFundingIfDue(now);
      v = this.account.valuation(marks, info.markets);
      const liquidating = getCopyMeta(this.store, 'liquidating') === '1';
      if (liquidating || (v.exposure > 0 && v.equity < v.maintenance)) {
        await this.liquidate(v, !liquidating);
        v = this.account.valuation(marks, info.markets);
      }
    }
    this.rollDay(v.equity);
    this.noteStop(v.equity);
    if (now - this.lastEquityPoint >= EQUITY_POINT_MS) {
      insertCopyEquity(this.store, { time: now, equity: v.equity, balance: v.balance, margin: v.margin, exposure: v.exposure });
      this.lastEquityPoint = now;
    }
    saveCopyLive(this.store, this.snapshot(v, marks, info.markets, now));
    this.noteValuation(now);
    this.supervisor?.fillOutcomes(marks);
    this.watch?.fillOutcomes(marks);
    saveCopyState(this.store, this.account.state());
    await this.reportPreviousDay(v);
  }

  private async applyFundingIfDue(now: number): Promise<void> {
    const hour = Math.floor(now / HOUR);
    const last = getCopyMeta(this.store, 'lastFundingHour');
    if (last === null) {
      setCopyMeta(this.store, 'lastFundingHour', String(hour)); // pas de rattrapage des heures passées
      return;
    }
    if (hour <= Number(last)) return;
    const info = await this.marketInfo(true);
    if (!info) return;
    const rows: { time: number; coin: string; rate: number; amount: number }[] = [];
    for (const p of this.account.state().positions) {
      const ctx = info.ctxs[p.coin];
      if (!ctx) continue;
      const amount = -p.szi * ctx.oraclePx * ctx.funding;
      this.account.applyFunding(p.coin, amount);
      rows.push({ time: hour * HOUR, coin: p.coin, rate: ctx.funding, amount });
    }
    this.store.transaction(() => {
      insertCopyFunding(this.store, rows);
      setCopyMeta(this.store, 'lastFundingHour', String(hour));
      saveCopyState(this.store, this.account.state());
    });
  }

  /** `first` : début de l'événement (journal et alerte une seule fois) ; sinon on poursuit la clôture en silence. */
  private async liquidate(v: Valuation, first: boolean): Promise<void> {
    if (first) {
      setCopyMeta(this.store, 'liquidating', '1');
      setCopyMeta(this.store, 'liquidatedDay', parisDay(this.now()));
      this.journal('liquidation', `Liquidation : équité ${formatMoney(v.equity)} sous la marge de maintien `
        + `${formatMoney(v.maintenance)}, toutes les positions sont soldées`);
      this.notify({
        title: this.deps.account ? `💥 Copie ${this.deps.account.label} liquidée` : '💥 Copie liquidée',
        body: `Équité ${formatMoney(v.equity)} sous la marge de maintien. → ${copyLink(this.deps.dashboardUrl, this.deps.account)}`,
        priority: 'high',
        critical: true,
      });
    }
    for (const p of this.account.state().positions) {
      await this.execute({ coin: p.coin, sz: -p.szi, reason: 'liquidation', contributors: [] });
    }
    if (this.account.state().positions.length === 0) setCopyMeta(this.store, 'liquidating', '0');
  }

  private snapshot(v: Valuation, marks: Record<string, number>, markets: Record<string, MarketInfo>, now: number): LiveSnapshot {
    const share = (Math.max(0, v.equity) * this.deps.cfg.leverageMultiplier) / this.deps.cfg.traders;
    return {
      ...v,
      time: now,
      marginLevel: v.margin > 0 ? (v.equity / v.margin) * 100 : null,
      capFactor: this.capFactor,
      stopped: this.isStopped(v.equity),
      positions: this.account.state().positions.map((p) => {
        const m = marks[p.coin];
        const markPx = m !== undefined && m > 0 ? m : p.entryPx;
        return {
          ...p,
          markPx,
          value: Math.abs(p.szi) * markPx,
          unrealizedPnl: p.szi * (markPx - p.entryPx),
          liquidationPx: this.account.liquidationPx(p.coin, marks, markets),
          contributors: this.targets.get(p.coin)?.contributors ?? [],
        };
      }),
      traders: [...this.traders.values()].map((t) => ({
        address: t.address,
        rank: t.rank,
        accountValue: t.accountValue,
        exposure: t.accountValue > 0
          ? t.positions.reduce((s, p) => s + Math.abs(p.szi) * (marks[p.coin] ?? 0), 0) * (share / t.accountValue) * this.capFactor
          : 0,
        sidelined: this.sidelines.reason(t.address),
      })),
    };
  }

  private async reportPreviousDay(v: Valuation): Promise<void> {
    const prev = this.account.state().previousDay;
    if (!prev || prev.endEquity === undefined || getCopyMeta(this.store, 'lastReportedDay') === prev.day) return;
    setCopyMeta(this.store, 'lastReportedDay', prev.day);
    const [start, end] = parisDayBounds(prev.day);
    const orders = listCopyOrdersSince(this.store, start).filter((o) => o.time < end);
    const advice = this.supervisor
      ? (() => {
        const mode = reportedMode(this.deps.cfg.supervisor.mode);
        const day = summarizeAdvice(listAdviceBetween(this.store, start, end), this.deps.cfg.feeRate, end, mode);
        const all = summarizeAdvice(listAdviceBetween(this.store, 0, end), this.deps.cfg.feeRate, end, mode);
        return day.count > 0 ? { count: day.count, byDecision: day.byDecision, net24h: all.h24.n > 0 ? all.h24.net : null } : undefined;
      })()
      : undefined;
    const watch = this.watch
      ? (() => {
        const day = summarizeWatch(listWatchBetween(this.store, start, end), end);
        const all = summarizeWatch(listWatchBetween(this.store, 0, end), end);
        return day.count > 0
          ? { count: day.count, valider: day.byVerdict.valider, refuser: day.byVerdict.refuser, net24h: all.h24.n > 0 ? all.h24.net : null }
          : undefined;
      })()
      : undefined;
    this.notify(formatCopyReport({
      day: prev.day, startEquity: prev.startEquity, endEquity: prev.endEquity,
      startingCapital: this.deps.cfg.startingCapital, orderCount: orders.length,
      fees: orders.reduce((s, o) => s + o.fee, 0),
      funding: sumCopyFundingBetween(this.store, start, end),
      exposure: v.exposure, advice, watch,
    }, this.deps.dashboardUrl, this.deps.account));
  }
}

/** Trous courts enregistrés (table meta) ; état vide si absent ou illisible. */
function readShortGaps(db: Db): ShortGapState {
  try {
    const parsed = JSON.parse(getCopyMeta(db, 'shortGaps') ?? 'null') as { gaps?: unknown } | null;
    const gaps = Array.isArray(parsed?.gaps) ? parsed.gaps : [];
    return {
      gaps: gaps.filter((g): g is { at: number; ms: number } =>
        !!g && typeof g === 'object' && typeof (g as { at?: unknown }).at === 'number' && typeof (g as { ms?: unknown }).ms === 'number'),
    };
  } catch {
    return emptyShortGaps();
  }
}
