// apps/worker/src/watch.ts
import type { WatchConfig } from '@copyledger/core/config';
import {
  WATCH_SETTINGS, WATCH_SETTING_LABEL, WATCH_SETTINGS_SCHEMA, WATCH_SETTINGS_SYSTEM, WATCH_VALIDATOR_SCHEMA, WATCH_VALIDATOR_SYSTEM,
  WATCH_WALLET_SCHEMA, WATCH_WALLET_SYSTEM, buildSettingsPrompt, buildValidatorPrompt, buildWalletPrompt, formatWatchChange, formatWatchValue, parisDay, parisHour,
  parseSettingsWatch, parseValidator, parseWalletWatch, positionsResult, watchNum, withinBounds,
  type JournalKind, type WatchKind, type WatchOverride, type WatchPosition, type WatchRecord, type WatchSetting, type WatchTraderView,
} from '@copyledger/core/copy';
import {
  countOpusSince, countWatchAppliedSince, deleteWatchOverride, getCopyMeta, getWatchProposal, insertWatchProposal, latestAppliedBefore,
  listWatchDue, listWatchOverrides, recentWatchTarget, setCopyMeta, setWatchOutcome, setWatchStatus, upsertWatchOverride, type Db,
} from '@copyledger/core/db';
import { shortAddr } from '@copyledger/core/format';
import type { Alert } from './alerts';
import type { RunClaude } from './claude-runner';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Au-delà de ce retard sur l'échéance de 24 h, le prix relevé ne vaut plus pour le bilan. */
const LATE_MS = HOUR;
/** Une même cible n'est pas reproposée avant ce délai. */
const REPROPOSE_MS = 6 * HOUR;

/** Ce que la veille demande au service de copie. */
export interface WatchHost {
  /** Traders copiés qui ne sont pas déjà mis de côté. Vide tant que le classement ou les prix ne sont pas connus. */
  traders(): WatchTraderView[];
  /** Traders mis de côté aujourd'hui, toutes causes confondues. */
  sidelinedCount(): number;
  /**
   * Traders copiés et non écartés que cette valeur du réglage écarterait en plus, par les règles fixes ; 0 pour un réglage qui
   * n'écarte personne ; null si l'état des traders n'est pas connu (classement ou prix absents) : on ne sait pas, on ne suppose pas 0.
   */
  wouldSideline(setting: WatchSetting, value: number): number | null;
  /** Met le trader de côté jusqu'à demain ; faux s'il l'est déjà ou n'est pas copié. */
  sideline(address: string, reason: string): boolean;
  /** Lève une mise de côté faite par la veille ; faux si elle n'existe plus ou n'est pas de la veille. */
  unsideline(address: string): boolean;
  /** Part du compte copié qui vient de ce trader (taille signée, prix de référence). */
  positionsOf(address: string): WatchPosition[];
  /** Valeurs de la config, hors surcharges de la veille. */
  baseSettings(): Record<WatchSetting, number>;
  settingsContext(): { balance: string; journal: string[] };
}

export interface WatchDeps {
  db: Db;
  cfg: WatchConfig;
  host: WatchHost;
  runWatch: RunClaude;
  runValidate: RunClaude;
  journal: (kind: JournalKind, message: string) => void;
  notify: (a: Alert) => void;
  link: string;
  label: string;
  now: () => number;
  log: (m: string) => void;
}

interface Proposal {
  kind: WatchKind;
  target: string;
  valueBefore: number | null;
  valueProposed: number | null;
  reason: string;
  haikuMs: number;
  evidence: string;
  positions: WatchPosition[] | null;
}

type Cancel = { ok: true } | { ok: false; error: string };

export class WatchAgent {
  private queue: Promise<void> = Promise.resolve();
  private busy = false;
  private readonly failures = { watch: 0, validate: 0 };
  private pauseUntil = -Infinity;
  private lastWalletCycle = -Infinity;
  private readonly prev: Record<string, Record<string, number>> = {};
  private readonly active = new Map<WatchSetting, WatchOverride>();
  private readonly abort = new AbortController();

  constructor(private readonly d: WatchDeps) {
    for (const o of listWatchOverrides(d.db)) {
      if (this.usable(o)) this.active.set(o.setting, o);
      else this.dropUnusable(o);
    }
  }

  /** Une surcharge illisible (réglage inconnu, hors des bornes actuelles) est retirée : elle ne resterait « appliquée » et affichée que pour rien. */
  private dropUnusable(o: WatchOverride): void {
    const known = WATCH_SETTINGS.includes(o.setting);
    const what = known ? `${WATCH_SETTING_LABEL[o.setting]} ${formatWatchValue(o.setting, o.value)}` : `${o.setting} ${watchNum(o.value)}`;
    this.d.journal('agent', `Veille : surcharge ignorée et retirée : ${what}, hors de la liste des réglages ou hors des bornes actuelles`);
    deleteWatchOverride(this.d.db, o.setting);
    if (getWatchProposal(this.d.db, o.proposalId)?.status === 'appliquée') setWatchStatus(this.d.db, o.proposalId, { status: 'expirée' });
  }

  /** Une surcharge ne se lit que si son réglage est de la liste fermée et sa valeur dans les bornes de la config actuelle. */
  private usable(o: WatchOverride): boolean {
    return WATCH_SETTINGS.includes(o.setting) && withinBounds(o.setting, o.value, this.d.cfg.bounds);
  }

  private get mode(): 'observation' | 'actif' {
    return this.d.cfg.mode === 'actif' ? 'actif' : 'observation';
  }

  /** Réglages surchargés en vigueur ; rien en observation. */
  overrides(now: number): Partial<Record<WatchSetting, number>> {
    if (this.d.cfg.mode !== 'actif') return {};
    const out: Partial<Record<WatchSetting, number>> = {};
    for (const [setting, o] of this.active) if (o.expiresAt > now && this.usable(o)) out[setting] = o.value;
    return out;
  }

  /** Appelé toutes les 10 s par le service de copie : lance un cycle s'il est dû et qu'aucun n'est en cours. */
  tick(): void {
    const now = this.d.now();
    this.expire(now);
    if (this.abort.signal.aborted || this.busy || now < this.pauseUntil) return;
    if (this.settingsDue(now)) this.run(() => this.settingsCycle(now));
    else if (now - this.lastWalletCycle >= this.d.cfg.walletIntervalMs) this.run(() => this.walletCycle(now));
  }

  idle(): Promise<void> {
    return this.queue;
  }

  stop(): void {
    this.abort.abort();
  }

  /** Prix à 24 h des mises de côté proposées : ce qu'elles auraient évité ou fait manquer. */
  fillOutcomes(marks: Record<string, number>): void {
    const now = this.d.now();
    for (const r of listWatchDue(this.d.db, now)) {
      if (now - r.time - DAY > LATE_MS) {
        setWatchOutcome(this.d.db, r.id, null, 'non mesurable');
        continue;
      }
      let positions: WatchPosition[];
      try {
        positions = JSON.parse(r.positionsJson ?? '[]') as WatchPosition[];
      } catch {
        setWatchOutcome(this.d.db, r.id, null, 'non mesurable');
        continue;
      }
      const px: Record<string, number> = {};
      for (const p of positions) {
        const m = marks[p.coin];
        if (m !== undefined && m > 0) px[p.coin] = m;
      }
      const result = positionsResult(positions, px);
      if (result !== null) setWatchOutcome(this.d.db, r.id, result, 'ok');
    }
  }

  /** Annule un changement appliqué : lève la mise de côté, ou rétablit la valeur d'avant du réglage. */
  cancel(id: number): Cancel {
    const row = getWatchProposal(this.d.db, id);
    if (!row) return { ok: false, error: 'proposition inconnue' };
    if (row.status !== 'appliquée') return { ok: false, error: 'rien à annuler' };
    const now = this.d.now();
    if (row.kind === 'wallet') {
      // La mise de côté dure jusqu'à demain : celle d'un jour passé est finie, et lever celle d'aujourd'hui serait une autre action.
      if (row.appliedAt === null || parisDay(row.appliedAt) !== parisDay(now)) return { ok: false, error: 'mise de côté d\'un jour passé' };
      if (!this.d.host.unsideline(row.target)) return { ok: false, error: 'mise de côté déjà terminée' };
      this.d.journal('agent', `Annulation : ${shortAddr(row.target)} n'est plus mis de côté`);
    } else {
      const setting = row.target as WatchSetting;
      const cur = this.active.get(setting);
      if (!cur || cur.proposalId !== id || cur.expiresAt <= now) return { ok: false, error: 'ce changement n\'est plus en vigueur' };
      deleteWatchOverride(this.d.db, setting);
      this.active.delete(setting);
      const before = latestAppliedBefore(this.d.db, setting, id);
      const ttl = this.d.cfg.overrideTtlDays * DAY;
      if (before && before.appliedAt !== null && before.valueProposed !== null && before.appliedAt + ttl > now) {
        const o: WatchOverride = {
          setting, value: before.valueProposed, proposalId: before.id, effectiveAt: before.appliedAt, expiresAt: before.appliedAt + ttl,
        };
        upsertWatchOverride(this.d.db, o);
        this.active.set(setting, o);
      }
      const back = this.overrides(now)[setting] ?? this.d.host.baseSettings()[setting];
      this.d.journal('agent', `Annulation : ${WATCH_SETTING_LABEL[setting]} revient à ${formatWatchValue(setting, back)}`);
    }
    setWatchStatus(this.d.db, id, { status: 'annulée', cancelledAt: now });
    return { ok: true };
  }

  private run(job: () => Promise<void>): void {
    this.busy = true;
    this.queue = job()
      .catch((err) => this.d.log(`veille : ${(err as Error).message}`))
      .finally(() => { this.busy = false; });
  }

  private settingsDue(now: number): boolean {
    return parisHour(now) >= this.d.cfg.settingsHour && getCopyMeta(this.d.db, 'watchSettingsDay') !== parisDay(now);
  }

  /** Surcharges échues : la valeur de la config revient. */
  private expire(now: number): void {
    for (const [setting, o] of this.active) {
      if (o.expiresAt > now) continue;
      deleteWatchOverride(this.d.db, setting);
      this.active.delete(setting);
      if (getWatchProposal(this.d.db, o.proposalId)?.status === 'appliquée') {
        setWatchStatus(this.d.db, o.proposalId, { status: 'expirée' });
      }
      this.d.journal('agent', `Veille : ${WATCH_SETTING_LABEL[setting]} revient à ${formatWatchValue(setting, this.d.host.baseSettings()[setting])} `
        + `(changement expiré après ${this.days()})`);
    }
  }

  private effectiveSettings(now: number): Record<WatchSetting, number> {
    return { ...this.d.host.baseSettings(), ...this.overrides(now) };
  }

  private async walletCycle(now: number): Promise<void> {
    const traders = this.d.host.traders();
    if (traders.length === 0) return;
    this.lastWalletCycle = now;
    const prompt = buildWalletPrompt(traders, this.prev, now);
    for (const t of traders) this.prev[t.address] = Object.fromEntries(t.positions.map((p) => [p.coin, p.szi]));
    const res = await this.d.runWatch({
      system: WATCH_WALLET_SYSTEM, prompt, schema: WATCH_WALLET_SCHEMA, timeoutMs: this.d.cfg.timeoutMs, signal: this.abort.signal,
    });
    if (this.abort.signal.aborted) return;
    const findings = res.ok ? parseWalletWatch(res.output, new Set(traders.map((t) => t.address))) : null;
    if (!findings) {
      this.noteFailure('watch', res.ok ? 'réponse hors schéma' : res.error);
      return;
    }
    this.noteFailure('watch', null);
    for (const f of findings) {
      if (this.abort.signal.aborted || this.d.now() < this.pauseUntil) return;
      await this.propose({
        kind: 'wallet', target: f.address, valueBefore: null, valueProposed: null, reason: f.reason, haikuMs: res.durationMs,
        evidence: prompt, positions: this.d.host.positionsOf(f.address),
      });
    }
  }

  private async settingsCycle(now: number): Promise<void> {
    // Une tentative par jour : un échec n'est pas retenté avant demain.
    setCopyMeta(this.d.db, 'watchSettingsDay', parisDay(now));
    const settings = this.effectiveSettings(now);
    const ctx = this.d.host.settingsContext();
    const prompt = buildSettingsPrompt({
      settings, base: this.d.host.baseSettings(), bounds: this.d.cfg.bounds, balance: ctx.balance, journal: ctx.journal,
    });
    const res = await this.d.runWatch({
      system: WATCH_SETTINGS_SYSTEM, prompt, schema: WATCH_SETTINGS_SCHEMA, timeoutMs: this.d.cfg.timeoutMs, signal: this.abort.signal,
    });
    if (this.abort.signal.aborted) return;
    const parsed = res.ok ? parseSettingsWatch(res.output) : null;
    if (parsed === null) {
      this.noteFailure('watch', res.ok ? 'réponse hors schéma' : res.error);
      return;
    }
    this.noteFailure('watch', null);
    if (parsed === 'aucun') return;
    await this.propose({
      kind: 'reglage', target: parsed.setting, valueBefore: settings[parsed.setting], valueProposed: parsed.value,
      reason: parsed.reason, haikuMs: res.durationMs, evidence: prompt, positions: null,
    });
  }

  /** Vérifie les limites ; renvoie la cause d'un « hors bornes », ou null. */
  private limitProblem(p: Proposal, now: number): string | null {
    if (p.kind === 'wallet') {
      return this.d.host.sidelinedCount() >= this.d.cfg.maxSidelined
        ? `déjà ${this.d.cfg.maxSidelined} traders mis de côté` : null;
    }
    const setting = p.target as WatchSetting;
    if (!WATCH_SETTINGS.includes(setting) || p.valueProposed === null || !withinBounds(setting, p.valueProposed, this.d.cfg.bounds)) {
      return 'valeur hors des bornes';
    }
    if (p.valueProposed === this.effectiveSettings(now)[setting]) return 'valeur inchangée'; // elle consommerait le changement du jour
    if (countWatchAppliedSince(this.d.db, 'reglage', now - DAY) > 0) return 'un changement de réglage a déjà été appliqué sur 24 h';
    // Les règles fixes écartent d'un coup tous les traders que la nouvelle valeur dépasse : la limite vaut aussi pour elles.
    const more = this.d.host.wouldSideline(setting, p.valueProposed);
    if (more === null) return 'valeur hors des bornes : l\'état des traders (classement ou prix) est encore inconnu, l\'effet sur les traders écartés ne peut pas être vérifié';
    if (more > 0 && this.d.host.sidelinedCount() + more > this.d.cfg.maxSidelined) {
      return `valeur hors des bornes : elle écarterait ${more} trader(s) de plus, au-delà de la limite de ${this.d.cfg.maxSidelined} traders écartés `
        + `en même temps (${this.d.host.sidelinedCount()} déjà écartés)`;
    }
    return null;
  }

  private async propose(p: Proposal): Promise<void> {
    const now = this.d.now();
    const recent = recentWatchTarget(this.d.db, p.kind, p.target, now - DAY);
    if (recent.some((r) => r.cancelledAt !== null && now - r.cancelledAt < DAY)) return; // annulée : bloquée 24 h
    if (recent.some((r) => now - r.time < REPROPOSE_MS)) return;
    const positions = p.positions && p.positions.length > 0 ? p.positions : null;
    const base: WatchRecord = {
      time: now, kind: p.kind, target: p.target, valueBefore: p.valueBefore, valueProposed: p.valueProposed, reason: p.reason,
      verdict: null, verdictReason: null, failure: null, haikuMs: p.haikuMs, opusMs: null, mode: this.mode, status: 'refusée',
      appliedAt: null, cancelledAt: null, positionsJson: positions ? JSON.stringify(positions) : null, result24h: null,
      measure: p.kind === 'reglage' || !positions ? 'non mesurable' : null,
    };
    const early = this.limitProblem(p, now);
    if (early) {
      insertWatchProposal(this.d.db, { ...base, status: 'hors bornes', failure: early });
      return;
    }
    if (countOpusSince(this.d.db, now - DAY) >= this.d.cfg.opusPerDay) {
      insertWatchProposal(this.d.db, { ...base, failure: `quota d'Opus atteint (${this.d.cfg.opusPerDay} par jour)` });
      return;
    }
    const res = await this.d.runValidate({
      system: WATCH_VALIDATOR_SYSTEM, schema: WATCH_VALIDATOR_SCHEMA, timeoutMs: this.d.cfg.timeoutMs, signal: this.abort.signal,
      prompt: buildValidatorPrompt({
        proposal: this.describe(p), evidence: p.evidence, current: this.currentState(p, now),
        recent: recent.map((r) => `${r.status} (${r.verdictReason ?? r.failure ?? r.reason})`),
      }),
    });
    if (this.abort.signal.aborted) return;
    const verdict = res.ok ? parseValidator(res.output) : null;
    const failure = res.ok ? (verdict ? null : 'réponse hors schéma') : res.error;
    this.noteFailure('validate', failure);
    const rec: WatchRecord = {
      ...base, opusMs: res.durationMs, verdict: verdict?.verdict ?? null, verdictReason: verdict?.reason ?? null, failure,
    };
    if (failure || verdict?.verdict !== 'valider') {
      insertWatchProposal(this.d.db, rec); // statut « refusée » : sans verdict « valider », rien ne s'applique
      return;
    }
    const late = this.limitProblem(p, this.d.now());
    if (late) {
      insertWatchProposal(this.d.db, { ...rec, status: 'hors bornes', failure: late });
      return;
    }
    if (this.d.cfg.mode !== 'actif') {
      insertWatchProposal(this.d.db, { ...rec, status: 'observée' });
      return;
    }
    const at = this.d.now();
    if (p.kind === 'wallet') {
      if (!this.d.host.sideline(p.target, p.reason)) {
        insertWatchProposal(this.d.db, { ...rec, status: 'hors bornes', failure: 'trader déjà mis de côté ou plus copié' });
        return;
      }
      insertWatchProposal(this.d.db, { ...rec, status: 'appliquée', appliedAt: at });
      this.announce(p, verdict.reason, `${shortAddr(p.target)} mis de côté jusqu'à demain`);
      return;
    }
    const setting = p.target as WatchSetting;
    const id = insertWatchProposal(this.d.db, { ...rec, status: 'appliquée', appliedAt: at });
    const o: WatchOverride = {
      setting, value: p.valueProposed!, proposalId: id, effectiveAt: at, expiresAt: at + this.d.cfg.overrideTtlDays * DAY,
    };
    upsertWatchOverride(this.d.db, o);
    this.active.set(setting, o);
    const until = new Date(o.expiresAt).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
    this.announce(p, verdict.reason, `${formatWatchChange(setting, p.valueBefore, p.valueProposed)} (jusqu'au ${until})`);
  }

  /** Durée d'une surcharge, d'après la config : « 7 jours ». */
  private days(): string {
    const n = this.d.cfg.overrideTtlDays;
    return `${watchNum(n)} ${n > 1 ? 'jours' : 'jour'}`;
  }

  private describe(p: Proposal): string {
    return p.kind === 'wallet'
      ? `Mettre le trader ${p.target} de côté jusqu'à demain : ${p.reason}`
      : `Passer ${p.target} de ${p.valueBefore === null ? '—' : watchNum(p.valueBefore)} à ${p.valueProposed === null ? '—' : watchNum(p.valueProposed)} `
        + `pour ${this.days()} : ${p.reason}`;
  }

  private currentState(p: Proposal, now: number): string {
    if (p.kind === 'wallet') return `${this.d.host.sidelinedCount()} trader(s) déjà mis de côté sur ${this.d.cfg.maxSidelined} au plus`;
    const s = this.effectiveSettings(now);
    const setting = p.target as WatchSetting;
    const b = this.d.cfg.bounds[setting];
    const more = p.valueProposed === null ? 0 : (this.d.host.wouldSideline(setting, p.valueProposed) ?? 0);
    return `${p.target} vaut ${watchNum(s[setting])}, bornes ${watchNum(b.min)} à ${watchNum(b.max)} ; la valeur proposée écarterait ${more} trader(s) de plus `
      + `(${this.d.host.sidelinedCount()} déjà écartés sur ${this.d.cfg.maxSidelined} au plus)`;
  }

  private announce(p: Proposal, verdictReason: string, applied: string): void {
    this.d.journal('agent', `Veille : ${applied} — ${p.reason}`);
    this.d.notify({
      title: `🛰️ Veille · ${this.d.label}`,
      body: [applied, `Raison : ${p.reason}`, `Opus : ${verdictReason}`, `Annulable depuis ${this.d.link}`].join('\n'),
      priority: 'default',
    });
  }

  private noteFailure(kind: 'watch' | 'validate', failure: string | null): void {
    if (!failure) {
      this.failures[kind] = 0;
      return;
    }
    this.failures[kind] += 1;
    if (this.failures[kind] < this.d.cfg.failuresBeforePause) return;
    this.failures[kind] = 0;
    this.pauseUntil = this.d.now() + this.d.cfg.pauseMs;
    this.d.journal('agent', `Agent de veille indisponible ${this.d.cfg.failuresBeforePause} fois de suite (dernière cause : ${failure}) : `
      + `pause de ${Math.round(this.d.cfg.pauseMs / 60_000)} min`);
  }
}
