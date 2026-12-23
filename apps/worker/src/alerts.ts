import { dec1, formatPx, formatSignedUsd, formatUsd, pct, shortAddr, signedPct } from '@copyledger/core/format';
import type { EventType, TrackerEvent, WalletInfo } from '@copyledger/core/types';

export interface Alert {
  title: string;
  body: string;
  priority: 'high' | 'default';
  /** À ne pas perdre (stop, liquidation, compte réel) : gardée et renvoyée pendant 24 h si le réseau ou le service est en panne. */
  critical?: true;
}
export interface Sender {
  name: string;
  send(alert: Alert): Promise<void>;
  /** Écart minimal entre deux envois sur ce canal (file d'attente). */
  minGapMs?: number;
}

/** Le service a demandé d'attendre avant de réessayer (HTTP 429). */
export class RetryAfterError extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
  }
}

/** Refus HTTP du service d'alertes ; un 4xx (jeton ou sujet invalide) ne passera pas mieux plus tard. */
export class HttpError extends Error {
  constructor(label: string, readonly status: number) {
    super(`${label}: HTTP ${status}`);
  }
}

export const ALERT_TIMEOUT_MS = 10_000;
export const TELEGRAM_GAP_MS = 1100;
export const NTFY_GAP_MS = 200;
const DEFAULT_RETRY_AFTER_S = 5;
/** Au-delà, on abandonne le message plutôt que de réessayer trop tôt ou de bloquer la file du canal. */
const MAX_RETRY_AFTER_MS = 60_000;
/** Alerte critique gardée : nouvel essai après 30 s, puis deux fois plus tard à chaque échec, 5 min au plus ; abandon après 24 h. */
const KEEP_RETRY_MIN_MS = 30_000;
const KEEP_RETRY_MAX_MS = 5 * 60_000;
const KEEP_MAX_MS = 24 * 3_600_000;
/** Attentes imposées par un 429 acceptées pour un même message, en plus des essais ordinaires. */
const MAX_RATE_LIMIT_WAITS = 6;

const EMOJI: Record<EventType, string> = {
  OPEN: '🟢', CLOSE: '⚪️', INCREASE: '➕', DECREASE: '➖', FLIP: '🔄',
  LIQUIDATION: '💀', ENTER_TRACKING: '⭐️', EXIT_TRACKING: '👋',
};

export function formatAlert(ev: TrackerEvent, info: WalletInfo, dashboardUrl: string): Alert {
  const who = [
    info.rank != null ? `#${info.rank}` : 'épinglé',
    info.score != null ? `(score ${info.score.toFixed(2)})` : null,
    shortAddr(ev.address),
  ].filter(Boolean).join(' ');
  const what =
    ev.type === 'ENTER_TRACKING' ? 'ENTRE DANS LE SUIVI'
      : ev.type === 'EXIT_TRACKING' ? 'SORT DU SUIVI'
        : [ev.type, ev.side, ev.coin].filter(Boolean).join(' ');

  const lines: string[] = [];
  if (ev.sizeUsd != null) {
    const parts = [`Taille ${formatUsd(ev.sizeUsd)}`];
    if (ev.leverage != null) parts.push(`levier ${ev.leverage}×`);
    if (ev.entryPx != null) parts.push(`entrée ${formatPx(ev.entryPx)}`);
    lines.push(parts.join(' · '));
  }
  if (ev.pnl != null) lines.push(`PnL ≈ ${formatSignedUsd(ev.pnl)}`);
  if (info.metrics) {
    const m = info.metrics;
    lines.push(`Profil : réussite ${pct(m.winRate)} · profit factor ${dec1(m.profitFactor)} · ROI 30 j ${signedPct(m.roi30d)}`);
  }
  lines.push(`→ ${dashboardUrl}/wallet/${ev.address}`);

  return {
    title: `${EMOJI[ev.type]} ${what} — ${who}`,
    body: lines.join('\n'),
    priority: info.mode === 'ws' || ev.type === 'LIQUIDATION' ? 'high' : 'default',
  };
}

async function postJson(
  fetchFn: typeof fetch, url: string, body: unknown, label: string, timeoutMs = ALERT_TIMEOUT_MS,
): Promise<void> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.ok) return;
  if (res.status === 429) {
    // Telegram donne `parameters.retry_after` dans le corps, d'autres services l'en-tête `Retry-After` ; ntfy ne donne rien
    // (son quota se recharge d'un message toutes les ~5 s) : attente par défaut de 5 s plutôt que 1 s.
    let retryAfter: unknown;
    try {
      retryAfter = ((await res.json()) as { parameters?: { retry_after?: unknown } })?.parameters?.retry_after;
    } catch {
      // corps illisible ou absent
    }
    const header = Number(res.headers.get('retry-after'));
    const seconds = typeof retryAfter === 'number' && retryAfter >= 0 ? retryAfter
      : Number.isFinite(header) && header > 0 && res.headers.get('retry-after') !== null ? header : DEFAULT_RETRY_AFTER_S;
    throw new RetryAfterError(`${label}: HTTP 429, réessayer dans ${seconds} s`, seconds * 1000);
  }
  throw new HttpError(label, res.status);
}

export function telegramSender(opts: { token: string; chatId: string; fetch?: typeof fetch; timeoutMs?: number }): Sender {
  const fetchFn = opts.fetch ?? fetch;
  return {
    name: 'telegram',
    minGapMs: TELEGRAM_GAP_MS,
    send: (a) => postJson(fetchFn, `https://api.telegram.org/bot${opts.token}/sendMessage`,
      { chat_id: opts.chatId, text: `${a.title}\n${a.body}`, disable_web_page_preview: true }, 'Telegram', opts.timeoutMs),
  };
}

export function ntfySender(opts: { url: string; topic: string; fetch?: typeof fetch; timeoutMs?: number }): Sender {
  const fetchFn = opts.fetch ?? fetch;
  return {
    name: 'ntfy',
    minGapMs: NTFY_GAP_MS,
    send: (a) => postJson(fetchFn, opts.url.replace(/\/+$/, ''),
      { topic: opts.topic, title: a.title, message: a.body, priority: a.priority === 'high' ? 4 : 3 }, 'ntfy', opts.timeoutMs),
  };
}

export function sendersFromEnv(env: NodeJS.ProcessEnv, log: (m: string) => void): Sender[] {
  const out: Sender[] = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    out.push(telegramSender({ token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID }));
  } else log('Telegram désactivé : TELEGRAM_BOT_TOKEN ou TELEGRAM_CHAT_ID manquant');
  if (env.NTFY_URL && env.NTFY_TOPIC) {
    out.push(ntfySender({ url: env.NTFY_URL, topic: env.NTFY_TOPIC }));
  } else log('ntfy désactivé : NTFY_URL ou NTFY_TOPIC manquant');
  return out;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const canRetryLater = (alert: Alert, err: unknown) => alert.critical === true && !(err instanceof HttpError && err.status < 500);

const paris = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

interface DeliveryOptions { retries?: number; delayMs?: number; log?: (m: string) => void }

/** Envoie sur un canal avec jusqu'à `retries` essais ; un 429 impose son délai. */
async function deliver(s: Sender, alert: Alert, opts: DeliveryOptions & { keeps?: boolean }): Promise<void> {
  const retries = opts.retries ?? 3;
  const delayMs = opts.delayMs ?? 1000;
  const log = opts.log ?? console.error;
  let rateLimited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      await s.send(alert);
      return;
    } catch (err) {
      // Un 429 impose son délai et ne consomme pas d'essai ordinaire (un message d'une rafale ne doit pas être perdu pour ça).
      const tooLong = err instanceof RetryAfterError && err.retryAfterMs > MAX_RETRY_AFTER_MS;
      if (err instanceof RetryAfterError && !tooLong && rateLimited < MAX_RATE_LIMIT_WAITS) {
        rateLimited++;
        attempt--;
        await pause(err.retryAfterMs);
        continue;
      }
      if (tooLong || attempt >= retries) {
        if (!(opts.keeps && canRetryLater(alert, err))) log(`alerte ${s.name} abandonnée après ${attempt + rateLimited} envoi(s) dont ${rateLimited} attente(s) de limite de débit : ${(err as Error).message} · alerte « ${alert.title} »`);
        throw err;
      }
      // Un essai ordinaire qui retombe sur un 429 (attentes épuisées) respecte quand même le délai demandé.
      await pause(err instanceof RetryAfterError ? err.retryAfterMs : delayMs * attempt);
    }
  }
}

export async function dispatchAlert(alert: Alert, senders: Sender[], opts: DeliveryOptions = {}): Promise<boolean> {
  const results = await Promise.allSettled(senders.map((s) => deliver(s, alert, opts)));
  return results.some((r) => r.status === 'fulfilled');
}

/**
 * Crée un envoi d'alertes avec une file par canal : un seul message en cours
 * par canal, `minGapMs` entre la fin d'un envoi et le début du suivant, et les
 * nouveaux essais restent dans la file (ils ne doublent pas les messages suivants).
 * Une alerte critique qui échoue sort de la file (`false` est rendu) et repart plus tard, en mémoire seulement : un redémarrage la perd.
 */
export function createDispatcher(senders: Sender[], opts: DeliveryOptions = {}): (alert: Alert) => Promise<boolean> {
  const log = opts.log ?? console.error;
  const queues = senders.map((s) => ({ sender: s, tail: Promise.resolve(), lastEnd: Number.NEGATIVE_INFINITY }));
  type Queue = (typeof queues)[number];
  const enqueue = (q: Queue, alert: Alert, o: Parameters<typeof deliver>[2]): Promise<void> => {
    const job = q.tail.then(async () => {
      const wait = q.lastEnd + (q.sender.minGapMs ?? 0) - Date.now();
      if (wait > 0) await pause(wait);
      try {
        await deliver(q.sender, alert, o);
      } finally {
        q.lastEnd = Date.now();
      }
    });
    q.tail = job.catch(() => {});
    return job;
  };
  /** Garde une alerte critique et la renvoie hors de la file, pour ne pas retenir les suivantes. */
  const keep = (q: Queue, alert: Alert, since: number, delay = KEEP_RETRY_MIN_MS): void => {
    const timer = setTimeout(() => {
      const last = Date.now() - since >= KEEP_MAX_MS;
      const late = { ...alert, body: `⏱️ Envoi retardé, alerte du ${paris.format(since)}\n${alert.body}` };
      enqueue(q, late, { ...opts, retries: 1, keeps: !last }).catch((err) => {
        if (!last && canRetryLater(alert, err)) keep(q, alert, since, Math.min(delay * 2, KEEP_RETRY_MAX_MS));
      });
    }, delay);
    timer.unref?.();
  };
  return async (alert) => {
    const since = Date.now();
    const jobs = queues.map((q) => enqueue(q, alert, { ...opts, keeps: true }).catch((err) => {
      if (canRetryLater(alert, err)) {
        log(`alerte ${q.sender.name} en échec, gardée 24 h au plus : ${(err as Error).message} · alerte « ${alert.title} »`);
        keep(q, alert, since);
      }
      throw err;
    }));
    const results = await Promise.allSettled(jobs);
    return results.some((r) => r.status === 'fulfilled');
  };
}
