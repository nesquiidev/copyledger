// Compte réel : synchronisation depuis Hyperliquid, envoi des ordres, refus et pannes de lecture.
import { CopyAccount, bookMid, splitOrder, type Target } from '@copyledger/core/copy';
import { saveCopyState } from '@copyledger/core/db';
import { formatMoney } from '@copyledger/core/format';
import type { Book, MarketInfo } from '@copyledger/core/types';
import type { CopyContext } from './copy-context';
import { copyLink, formatGap, formatSz, type CopyAccountLabel } from './copy-format';
import { errorText, type LiveBroker, type LiveState } from './live-broker';

const HOUR = 3_600_000;
/** Compte réel : aucun ordre si la dernière synchronisation réussie date de plus de 60 s. */
const LIVE_STALE_MS = 60_000;
/** Compte réel illisible depuis ce délai : alerte. */
const LIVE_DOWN_ALERT_MS = 5 * 60_000;
const MAX_COINS_IN_ALERT = 8;

/** Compte réel : ordres envoyés (`reel`) ou seulement calculés et notés (`blanc`). */
export interface LiveDeps { mode: 'blanc' | 'reel'; broker: LiveBroker; maxOrderUsd: number; maxSlippage: number }

/** Ordre réellement exécuté : taille remplie (positive), prix moyen, prix médian du carnet à l'envoi. */
export interface LiveFill { sz: number; avgPx: number; mid: number }

/** `refusé` : rien n'est passé, c'est certain. `non confirmé` : peut-être passé. `non envoyé` : levier non réglé (réseau), l'ordre n'est pas parti. */
type Outcome = 'refusé' | 'non confirmé' | 'non envoyé';

export class LiveAccount {
  /** Heure de la dernière synchronisation réussie (-Infinity : à refaire avant tout ordre). */
  private lastSync = -Infinity;
  /** Valeur du compte lue à la dernière synchronisation réussie. */
  private lastAccountValue: number | null = null;
  /** Positions hors copie déjà notées au journal depuis le démarrage. */
  private startPositionsNoted = false;
  /** Refus du rééquilibrage en cours, regroupés par motif. */
  private readonly refusals = new Map<string, { coins: string[]; message: string; outcome: Outcome }>();
  /** Dernière alerte de refus par motif. */
  private readonly refusalAlerted = new Map<string, number>();
  /** Cryptos dont le dernier ordre a une issue inconnue ; elles passent en dernier pour ne pas bloquer les autres. */
  private readonly uncertain = new Set<string>();
  /** Début de la panne de lecture en cours (null : aucune) et alerte déjà envoyée. */
  private down: { since: number; alerted: boolean } | null = null;

  constructor(
    private readonly ctx: CopyContext,
    private readonly live: LiveDeps,
    private readonly dashboardUrl: string,
    private readonly label?: CopyAccountLabel,
  ) {}

  get maxOrderUsd(): number {
    return this.live.maxOrderUsd;
  }

  /** La dernière synchronisation réussie a moins de 60 s (jamais vrai avant la première). */
  fresh(): boolean {
    return this.ctx.now() - this.lastSync <= LIVE_STALE_MS;
  }

  /**
   * Compte local recopié depuis l'état d'Hyperliquid ; null si la lecture échoue. Le solde est choisi pour que l'équité locale
   * (solde + latent aux prix du cycle) égale la valeur du compte réel.
   */
  async sync(account: CopyAccount, marks: Record<string, number>, now: number): Promise<CopyAccount | null> {
    let st: LiveState;
    try {
      st = await this.live.broker.sync();
    } catch (err) {
      const message = errorText(err);
      this.ctx.log(`copie : synchronisation du compte réel en échec (${message})`);
      this.ctx.journalHourly('synchro', 'erreur', `Synchronisation du compte réel en échec (${message}) : aucun ordre tant qu'elle n'aboutit pas`);
      this.noteDown(now, message);
      return null;
    }
    this.noteUp();
    const prev = account.state();
    const positions = st.positions.map((p) => {
      const old = prev.positions.find((q) => q.coin === p.coin && Math.sign(q.szi) === Math.sign(p.szi));
      return { coin: p.coin, szi: p.szi, entryPx: p.entryPx, openedAt: old?.openedAt ?? now, funding: old?.funding ?? 0 };
    });
    const unrealized = positions.reduce((s, p) => {
      const m = marks[p.coin];
      const mark = m !== undefined && Number.isFinite(m) && m > 0 ? m : p.entryPx;
      return s + p.szi * (mark - p.entryPx);
    }, 0);
    const next = new CopyAccount({ ...prev, balance: st.accountValue - unrealized, positions });
    saveCopyState(this.ctx.store, next.state());
    this.lastSync = now;
    this.lastAccountValue = st.accountValue;
    return next;
  }

  /** Compte réel illisible : ses positions ne sont plus ni copiées ni fermées. Une alerte par panne, après 5 min. */
  noteDown(now: number, cause: string): void {
    this.down ??= { since: now, alerted: false };
    if (this.down.alerted || now - this.down.since < LIVE_DOWN_ALERT_MS) return;
    this.down.alerted = true;
    this.ctx.notify({
      title: `⚠️ Compte réel illisible depuis ${formatGap(now - this.down.since)}`,
      body: `${cause} : aucun ordre ne part, ni ouverture ni fermeture, tant que la lecture n'est pas revenue. → ${copyLink(this.dashboardUrl, this.label)}`,
      priority: 'high',
      critical: true,
    });
  }

  private noteUp(): void {
    const down = this.down;
    this.down = null;
    if (!down?.alerted) return;
    this.ctx.notify({
      title: '✅ Compte réel de nouveau lisible',
      body: `Après ${formatGap(this.ctx.now() - down.since)} : la copie reprend. → ${copyLink(this.dashboardUrl, this.label)}`,
      priority: 'default',
      critical: true,
    });
  }

  /** Une fois après le démarrage : valeur du compte réel et positions sans cible de copie, qui vont être soldées. */
  noteStartPositions(positions: { coin: string; szi: number }[], targets: Map<string, Target>): void {
    if (this.startPositionsNoted || this.lastAccountValue === null) return;
    this.startPositionsNoted = true;
    const outside = positions.filter((p) => !(targets.get(p.coin)?.szi));
    const value = `Compte réel synchronisé : valeur ${formatMoney(this.lastAccountValue)}`;
    this.ctx.journal('garde-fou', outside.length === 0
      ? `${value} ; aucune position hors copie au démarrage`
      : `${value} ; positions hors copie au démarrage : ${outside.map((p) => `${p.coin} (${formatSz(p.szi)})`).join(', ')} ; elles seront soldées`);
  }

  /** Ordres dans leur ordre d'envoi : ceux dont la dernière issue est inconnue passent en dernier. */
  order<T extends { coin: string }>(orders: T[]): T[] {
    return [...orders].sort((a, b) => Number(this.uncertain.has(a.coin)) - Number(this.uncertain.has(b.coin)));
  }

  /** Envoi (ou simple note à blanc) d'un ordre déjà limité par les garde-fous ; null si rien n'a été exécuté. `cur` : position actuelle. */
  async execute(coin: string, sz: number, book: Book, market: MarketInfo | undefined, cur: number): Promise<LiveFill | null> {
    if (!this.fresh()) return null;
    const mid = bookMid(book);
    if (mid === null) {
      this.ctx.journal('erreur', `${coin} : carnet vide, ordre reporté`);
      return null;
    }
    if (!market) {
      this.ctx.journal('erreur', `${coin} : marché inconnu, ordre réel reporté`);
      return null;
    }
    const { open } = splitOrder(cur, sz);
    const side = sz > 0 ? 'achat' : 'vente';
    if (this.live.mode === 'blanc') {
      this.ctx.journalHourly(`blanc|${coin}`, 'ordre', `à blanc : ${side} ${formatSz(Math.abs(sz))} ${coin} (≈ ${formatMoney(Math.abs(sz) * mid)})`);
      return null;
    }
    if (open !== 0) {
      const lev = await this.live.broker.ensureLeverage(coin, market);
      if (!lev.ok && lev.unavailable) {
        this.ctx.journalHourly(`absent|${coin}`, 'garde-fou', `${coin} : ${lev.error}, ordre ignoré`);
        return null;
      }
      if (!lev.ok) {
        this.refuseLive(coin, lev.error, lev.ambiguous ? 'non envoyé' : 'refusé');
        return null;
      }
    }
    const r = await this.live.broker.send({ coin, sz, mid, reduceOnly: open === 0 }, market, this.live.maxSlippage);
    // Rien n'est parti (crypto absente du réseau de test) : pas d'alerte, et les autres ordres continuent.
    if (!r.ok && r.unavailable) {
      this.ctx.journalHourly(`absent|${coin}`, 'garde-fou', `${coin} : ${r.error}, ordre ignoré`);
      return null;
    }
    if (!r.ok) {
      this.refuseLive(coin, r.error, r.ambiguous ? 'non confirmé' : 'refusé');
      return null;
    }
    this.uncertain.delete(coin);
    this.ctx.notify({
      title: `${sz > 0 ? '🟢' : '🔴'} Ordre réel : ${side} ${formatSz(r.sz)} ${coin} à ${formatMoney(r.avgPx)} (≈ ${formatMoney(r.sz * r.avgPx)})`,
      body: `Copie ${this.label?.label ?? 'réelle'} → ${copyLink(this.dashboardUrl, this.label)}`,
      priority: 'default',
      critical: true,
    });
    return { sz: r.sz, avgPx: r.avgPx, mid };
  }

  /**
   * Ordre réel refusé ou non confirmé : au journal une fois par heure et par crypto ; l'alerte attend `flushRefusals`. Refus certain :
   * les ordres des autres cryptos continuent. Sinon (réseau) : plus aucun ordre avant la synchro suivante.
   */
  private refuseLive(coin: string, error: string, outcome: Outcome): void {
    if (outcome !== 'refusé') {
      this.lastSync = -Infinity;
      this.uncertain.add(coin);
    } else this.uncertain.delete(coin);
    const message = errorText(error);
    this.ctx.journalHourly(`${outcome}|${coin}`, 'erreur', `${coin} : ordre réel ${outcome} (${message})${outcome === 'non confirmé' ? ', peut-être passé' : ''}`);
    // Adresses et nombres neutralisés : « asset=3 » et « asset=7 » sont le même motif.
    const key = `${outcome}|${message.replace(/0x[0-9a-f]+/gi, '0x').replace(/\d+([.,]\d+)?/g, '#')}`;
    const group = this.refusals.get(key);
    if (group) group.coins.push(coin);
    else this.refusals.set(key, { coins: [coin], message, outcome });
  }

  /** Fin d'un rééquilibrage : une alerte par motif, une fois par heure au plus (une clé invalide fait refuser toutes les cryptos). */
  flushRefusals(): void {
    const now = this.ctx.now();
    for (const [key, { coins, message, outcome }] of this.refusals) {
      if (now - (this.refusalAlerted.get(key) ?? -Infinity) < HOUR) continue;
      this.refusalAlerted.set(key, now);
      const n = coins.length;
      const names = coins.slice(0, MAX_COINS_IN_ALERT).join(', ') + (n > MAX_COINS_IN_ALERT ? ` et ${n - MAX_COINS_IN_ALERT} de plus` : '');
      this.ctx.notify({
        title: n === 1 ? `⚠️ Ordre réel ${outcome}` : `⚠️ ${n} ordres réels ${outcome}s`,
        body: `${names} : ${message}${outcome === 'non confirmé' ? ' ; il est peut-être passé, le compte est relu avant tout autre ordre' : ''}`
          + `${this.label ? ` (copie ${this.label.label})` : ''} → ${copyLink(this.dashboardUrl, this.label)}`,
        priority: 'high',
        critical: true,
      });
    }
    this.refusals.clear();
  }
}
