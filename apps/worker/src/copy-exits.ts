// Sorties douces : un trader qui quitte le top 10 garde ses copies en cours, sous des plafonds qui ne font que baisser.
import { copiedPositions, planOrders, type CopiedTrader, type CopyPosition, type Target } from '@copyledger/core/copy';
import { setCopyMeta } from '@copyledger/core/db';
import { shortAddr } from '@copyledger/core/format';
import type { MarketInfo } from '@copyledger/core/types';
import { readMeta, type CopyContext } from './copy-context';

const HOUR = 3_600_000;
/** Tailles des parts copiées : enregistrées au plus à ce rythme quand la liste des copies ne change pas. */
const COPIED_SAVE_MS = 60_000;

/** Sortie douce d'un trader : rang d'affichage, plafonds, part figée, dernière valeur connue et heure de sortie. */
interface Retiring { rank: number; caps: Record<string, number>; ratio?: number; value?: number; since?: number }

export class SoftExits {
  /** Sortie douce : traders sortis du top 10 dont on garde les copies en cours, avec leur rang d'origine et leurs plafonds. */
  private retiring: Record<string, Retiring>;
  /** crypto → adresse → position du trader (signée) que le compte a réellement reprise : ce qu'une sortie douce peut garder. */
  private copied: Record<string, Record<string, number>>;
  private copiedSaved = { at: -Infinity, keys: '', dirty: false };
  private retiringSaved = '';

  constructor(private readonly ctx: CopyContext) {
    this.retiring = readMeta(ctx.store, 'retiring', { traders: {} as Record<string, Retiring> }, 'traders').traders;
    this.dateOldExits();
    this.copied = readMeta(ctx.store, 'copied', { coins: {} as Record<string, Record<string, number>> }, 'coins').coins;
  }

  entries(): [string, Readonly<Retiring>][] {
    return Object.entries(this.retiring);
  }

  /** De retour dans le top 10 : trader normal (enregistré par le `save` qui suit le nouveau classement). */
  cancel(address: string, rank: number): void {
    if (!this.retiring[address]) return;
    delete this.retiring[address];
    this.ctx.journal('top10', `${shortAddr(address)} est de retour dans le top 10 (#${rank}) : sa sortie douce est annulée`);
  }

  /** Le trader quitte la copie : sa sortie douce est oubliée. */
  drop(address: string): void {
    delete this.retiring[address];
    this.save();
  }

  /** Début de la sortie douce d'un trader qui quitte le top 10 ; null s'il n'a aucune copie à conserver. */
  begin(t: CopiedTrader): CopiedTrader | null {
    // « Copies en cours » : la part de ce trader que le compte a reprise, pas le sens net du compte, qui mélange tous les
    // traders. Une position jamais copiée n'en est pas une, et ne doit pas pouvoir s'ouvrir après sa sortie.
    const held = !t.exitCaps && this.ctx.cfg.softExit
      ? t.positions.flatMap((p) => {
        const taken = this.copied[p.coin]?.[t.address] ?? 0;
        if (!p.szi || Math.sign(taken) !== Math.sign(p.szi)) return [];
        return [{ coin: p.coin, szi: Math.sign(p.szi) * Math.min(Math.abs(p.szi), Math.abs(taken)) }];
      })
      : [];
    if (held.length === 0) return null;
    const caps = Object.fromEntries(held.map((p) => [p.coin, p.szi]));
    const rank = this.ctx.cfg.traders + t.rank;
    this.retiring[t.address] = { rank, caps, since: this.ctx.now() };
    this.ctx.journal('top10', `Sortie de ${shortAddr(t.address)} (était #${t.rank}) : ses ${held.length} copie(s) en cours sont conservées, sans nouvelle ouverture ni augmentation, jusqu'à sa fermeture (${this.ctx.cfg.softExitMaxDays} jours au plus)`);
    return { ...t, rank, exitCaps: caps };
  }

  /** Dernière valeur connue d'un sortant, gardée pour un redémarrage (sans elle il serait soldé tant qu'il n'est pas relevé). */
  noteValue(address: string, accountValue: number): void {
    const r = this.retiring[address];
    if (!r || (r.value !== undefined && Math.abs(accountValue / r.value - 1) <= 0.01)) return;
    r.value = accountValue;
    this.save();
  }

  /** Relevé d'un trader en sortie : ses plafonds suivent ce qu'il a fermé ou réduit. */
  lowerCaps(t: CopiedTrader, positions: { coin: string; szi: number }[]): void {
    if (t.exitCaps) {
      // Les plafonds ne font que baisser : ce qu'il a fermé ou réduit ne peut plus être rouvert ni remonté par la copie.
      const caps = t.exitCaps;
      for (const coin of Object.keys(caps)) {
        const cur = positions.find((p) => p.coin === coin)?.szi ?? 0;
        if (!cur || Math.sign(cur) !== Math.sign(caps[coin]!)) delete caps[coin];
        else caps[coin] = Math.sign(cur) * Math.min(Math.abs(caps[coin]!), Math.abs(cur));
      }
      this.save();
    }
  }

  /**
   * Sortie douce : fige la part copiée d'un trader sorti du top 10 à sa valeur du premier rééquilibrage qui suit. Sans cela,
   * la cible grandit quand la valeur de son compte baisse (ratio = part ÷ valeur du compte) ou quand notre équité monte.
   */
  freezeRatios(traders: CopiedTrader[], equity: number): void {
    let changed = false;
    for (const t of traders) {
      const r = this.retiring[t.address];
      if (!t.exitCaps || !r || r.ratio !== undefined || !(t.accountValue > 0)) continue;
      r.ratio = Math.max(0, equity) / this.ctx.cfg.traders / t.accountValue;
      t.exitRatio = r.ratio;
      changed = true;
    }
    if (changed) this.save();
  }

  /** Sorties enregistrées avant la durée maximale, donc sans date : elles comptent à partir de maintenant. */
  private dateOldExits(): void {
    const undated = Object.values(this.retiring).filter((r) => r.since === undefined);
    if (undated.length === 0) return;
    for (const r of undated) r.since = this.ctx.now();
    this.save();
  }

  /** Sorties douces arrivées à leur durée maximale : le trader quitte la copie, ses copies restantes seront soldées. */
  expire(): string[] {
    const maxMs = this.ctx.cfg.softExitMaxDays * 24 * HOUR;
    const expired = Object.keys(this.retiring).filter((a) => this.ctx.now() - (this.retiring[a]!.since ?? this.ctx.now()) >= maxMs);
    if (expired.length === 0) return expired;
    for (const a of expired) {
      delete this.retiring[a];
      this.ctx.journal('top10', `${shortAddr(a)} : fin de sa sortie douce (${this.ctx.cfg.softExitMaxDays} jours), ses copies restantes sont soldées`);
    }
    this.save();
    return expired;
  }

  /**
   * Après un rééquilibrage : retient la part de chaque trader réellement reprise. Une crypto dont l'ordre n'est pas passé (stop
   * journalier, carnet, marge) garde ce qui était déjà repris, sans l'augmenter.
   */
  noteCopied(active: CopiedTrader[], ctx: { marks: Record<string, number>; markets: Record<string, MarketInfo>; equity: number;
    positions: CopyPosition[]; targets: Map<string, Target>; capFactor: number;
  }): void {
    const { positions } = ctx;
    const owned = new Map(positions.map((p) => [p.coin, p.szi]));
    const pending = new Set(planOrders({
      targets: ctx.targets, positions, marks: ctx.marks, markets: ctx.markets,
      minOrderUsd: this.ctx.cfg.minOrderUsd, rebalanceBand: this.ctx.cfg.rebalanceBand, stopped: false,
    }).map((o) => o.coin));
    const share = Math.max(0, ctx.equity) * this.ctx.cfg.leverageMultiplier / this.ctx.cfg.traders;
    const next: Record<string, Record<string, number>> = {};
    const parts = active.filter((t) => t.accountValue > 0).map((t) => ({
      t, ratio: Math.min(share / t.accountValue, t.exitRatio ?? Infinity), positions: copiedPositions(t),
    }));
    /** Part déjà reprise, au plus sa position actuelle, et rien s'il a changé de sens. */
    const kept = (coin: string, address: string, szi: number) => {
      const before = this.copied[coin]?.[address] ?? 0;
      return Math.sign(before) === Math.sign(szi) ? Math.sign(szi) * Math.min(Math.abs(szi), Math.abs(before)) : 0;
    };
    // Ordre pas (entièrement) passé : ce que le compte détient au-delà des parts déjà reprises est réparti entre les nouvelles.
    const progress = new Map<string, number>();
    for (const coin of pending) {
      let already = 0;
      let wanted = 0;
      for (const x of parts) {
        for (const p of x.positions) {
          if (p.coin !== coin) continue;
          already += x.ratio * kept(coin, x.t.address, p.szi);
          wanted += x.ratio * p.szi;
        }
      }
      const scale = wanted ? (ctx.targets.get(coin)?.szi ?? 0) / wanted : 0; // plafonds d'exposition compris
      const missing = (wanted - already) * scale;
      const f = missing ? ((owned.get(coin) ?? 0) - already * scale) / missing : 0;
      progress.set(coin, Math.min(1, Math.max(0, f)));
    }
    for (const { t, ratio: raw, positions: own } of parts) {
      const ratio = raw * ctx.capFactor;
      for (const p of own) {
        let taken = p.szi;
        if (pending.has(p.coin)) {
          const before = kept(p.coin, t.address, p.szi);
          taken = before + (progress.get(p.coin) ?? 0) * (p.szi - before);
        } else if (!owned.has(p.coin) && Math.abs(p.szi) * ratio * (ctx.marks[p.coin] ?? 0) < this.ctx.cfg.minOrderUsd) {
          taken = 0; // rien en compte : trop petite pour un ordre, et non compensée par un trader de sens opposé
        }
        if (taken) (next[p.coin] ??= {})[t.address] = taken;
      }
    }
    this.copied = next;
    this.copiedSaved.dirty = true;
    const keys = JSON.stringify(Object.entries(next).map(([coin, by]) => [coin, Object.keys(by)]));
    if (keys !== this.copiedSaved.keys || this.ctx.now() - this.copiedSaved.at >= COPIED_SAVE_MS) this.saveCopied(keys);
  }

  saveCopied(keys = this.copiedSaved.keys): void {
    if (!this.copiedSaved.dirty) return;
    setCopyMeta(this.ctx.store, 'copied', JSON.stringify({ coins: this.copied }));
    this.copiedSaved = { at: this.ctx.now(), keys, dirty: false };
  }

  save(): void {
    const json = JSON.stringify({ traders: this.retiring });
    if (json === this.retiringSaved) return;
    setCopyMeta(this.ctx.store, 'retiring', json);
    this.retiringSaved = json;
  }
}
