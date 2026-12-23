import type { SupervisorConfig } from '@copyledger/core/config';
import { ADVICE_SCHEMA, ADVICE_SYSTEM, parseAdvice, type AdviceDecision, type JournalKind } from '@copyledger/core/copy';
import { countAdviceSince, insertAdvice, listAdviceDue, setAdvicePrice, type Db } from '@copyledger/core/db';
import type { RunClaude } from './claude-runner';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Au-delà de ce retard sur l'échéance, le prix relevé ne vaut plus pour le bilan (service arrêté entre-temps). */
const LATE_MS = HOUR;

export type Gate = { action: 'pass' } | { action: 'hold' } | { action: 'limit'; maxOpen: number };

export interface GateRequest {
  coin: string;
  baseAbs: number; // taille absolue de la position avant la partie qui ouvre (0 : ouverture ou retournement)
  open: number; // partie de l'ordre qui ouvre ou augmente, signée
  refPx: number; // prix moyen du carnet
  prompt: () => string; // construit seulement si un appel part
}

export interface SupervisorDeps {
  db: Db;
  cfg: SupervisorConfig;
  run: RunClaude;
  journal: (kind: JournalKind, message: string) => void;
  onVerdict: () => void;
  now: () => number;
  log: (m: string) => void;
}

interface Verdict {
  until: number;
  decision: AdviceDecision | null; // null : avis indisponible
  factor: number;
  capAbs: number | null; // « réduire » : plafond fixé au premier usage
}

export class Supervisor {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly pending = new Map<string, number>(); // clé → heure de la demande
  private queue: Promise<void> = Promise.resolve();
  private failures = 0;
  private pauseUntil = -Infinity;
  private lastQuotaNote = -Infinity;
  private readonly abort = new AbortController();

  constructor(private readonly d: SupervisorDeps) {}

  gate(r: GateRequest): Gate {
    const { cfg } = this.d;
    if (cfg.mode === 'off' || r.open === 0) return { action: 'pass' };
    const now = this.d.now();
    const key = `${r.coin}|${r.open > 0 ? 'long' : 'short'}`;
    const verdict = this.verdicts.get(key);
    if (verdict && now < verdict.until) return cfg.mode === 'actif' ? this.apply(verdict, r) : { action: 'pass' };
    const requestedAt = this.pending.get(key);
    if (requestedAt !== undefined) {
      return cfg.mode === 'actif' && now - requestedAt < cfg.activeWaitMs ? { action: 'hold' } : { action: 'pass' };
    }
    const consult = r.baseAbs === 0 || Math.abs(r.open) * r.refPx >= cfg.minOrderUsd;
    if (!consult || !this.canCall(now)) return { action: 'pass' };
    if (!this.launch(key, r, now)) return { action: 'pass' };
    return cfg.mode === 'actif' ? { action: 'hold' } : { action: 'pass' };
  }

  /** Prix à 1 h et à 24 h des avis rendus ; 0 si le relevé arrive trop tard. */
  fillOutcomes(marks: Record<string, number>): void {
    const now = this.d.now();
    for (const r of listAdviceDue(this.d.db, now)) {
      const px = marks[r.coin];
      for (const [horizon, delay, current] of [['1h', HOUR, r.px1h], ['24h', DAY, r.px24h]] as const) {
        if (current !== null || now - r.time < delay) continue;
        if (now - r.time - delay > LATE_MS) setAdvicePrice(this.d.db, r.id, horizon, 0);
        else if (px !== undefined && px > 0) setAdvicePrice(this.d.db, r.id, horizon, px);
      }
    }
  }

  idle(): Promise<void> {
    return this.queue;
  }

  stop(): void {
    this.abort.abort();
  }

  private apply(v: Verdict, r: GateRequest): Gate {
    if (v.decision === 'ignorer') return { action: 'limit', maxOpen: 0 };
    if (v.decision !== 'réduire') return { action: 'pass' };
    v.capAbs ??= r.baseAbs + Math.abs(r.open) * v.factor;
    return { action: 'limit', maxOpen: Math.min(Math.abs(r.open), Math.max(0, v.capAbs - r.baseAbs)) };
  }

  private canCall(now: number): boolean {
    if (now < this.pauseUntil) return false;
    const { maxPerHour, maxPerDay } = this.d.cfg;
    const inFlight = this.pending.size;
    if (countAdviceSince(this.d.db, now - HOUR) + inFlight < maxPerHour
      && countAdviceSince(this.d.db, now - DAY) + inFlight < maxPerDay) return true;
    if (now - this.lastQuotaNote >= HOUR) {
      this.lastQuotaNote = now;
      this.d.journal('agent', `Quota de l'agent atteint (${maxPerHour} par heure, ${maxPerDay} sur 24 h) : plus d'avis pour l'instant`);
    }
    return false;
  }

  /** Met l'appel en file ; faux si le résumé n'a pas pu être construit (rien n'est alors en attente). */
  private launch(key: string, r: GateRequest, requestedAt: number): boolean {
    let prompt: string;
    try {
      prompt = r.prompt();
    } catch (err) {
      this.d.log(`agent : résumé impossible à construire pour ${r.coin} : ${(err as Error).message}`);
      return false;
    }
    this.pending.set(key, requestedAt);
    const mode = this.d.cfg.mode === 'actif' ? 'actif' : 'observation';
    let skipped = false;
    this.queue = this.queue
      .then(async () => {
        if (this.abort.signal.aborted) return;
        let timeoutMs = this.d.cfg.timeoutMs;
        if (mode === 'actif') {
          // L'ordre n'attend l'avis que pendant activeWaitMs : au-delà il est déjà parti, l'appel ne servirait plus.
          const remaining = requestedAt + this.d.cfg.activeWaitMs - this.d.now();
          if (remaining <= 0) {
            skipped = true;
            return;
          }
          timeoutMs = Math.min(timeoutMs, remaining);
        }
        const res = await this.d.run({ system: ADVICE_SYSTEM, prompt, schema: ADVICE_SCHEMA, timeoutMs, signal: this.abort.signal });
        if (this.abort.signal.aborted) return;
        const advice = res.ok ? parseAdvice(res.output) : null;
        const failure = res.ok ? (advice ? null : 'réponse hors schéma') : res.error;
        insertAdvice(this.d.db, {
          time: requestedAt, coin: r.coin, sz: r.open, valueUsd: Math.abs(r.open) * r.refPx, refPx: r.refPx,
          decision: advice?.decision ?? null, factor: advice?.factor ?? null, reason: advice?.reason ?? null,
          failure, durationMs: res.durationMs, mode, px1h: null, px24h: null,
        });
        this.verdicts.set(key, {
          until: requestedAt + this.d.cfg.verdictTtlMs, decision: advice?.decision ?? null,
          factor: advice?.factor ?? 1, capAbs: null,
        });
        if (mode === 'actif' && advice && advice.decision !== 'copier') {
          const [coin, side] = key.split('|');
          this.d.journal('agent', `Agent : ${advice.decision} ${coin} ${side} — ${advice.reason}`);
        }
        this.noteResult(failure);
      })
      .catch((err) => this.d.log(`agent : ${(err as Error).message}`))
      .finally(() => {
        this.pending.delete(key);
        if (skipped || this.abort.signal.aborted) return;
        try {
          this.d.onVerdict();
        } catch (err) {
          this.d.log(`agent : échec du rappel après avis : ${(err as Error).message}`);
        }
      })
      .catch(() => {}); // la file ne doit jamais rester rejetée
    return true;
  }

  private noteResult(failure: string | null): void {
    if (!failure) {
      this.failures = 0;
      return;
    }
    this.failures += 1;
    if (this.failures < this.d.cfg.failuresBeforePause) return;
    this.failures = 0;
    this.pauseUntil = this.d.now() + this.d.cfg.pauseMs;
    this.d.journal('agent', `Agent indisponible ${this.d.cfg.failuresBeforePause} fois de suite (dernière cause : ${failure}) : `
      + `pause de ${Math.round(this.d.cfg.pauseMs / 60_000)} min, les règles fixes décident seules`);
  }
}
