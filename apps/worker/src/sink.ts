import { getWallet, insertEvent, type Db } from '@copyledger/core/db';
import type { StoredEvent, StreamMessage, TrackerEvent, WalletInfo } from '@copyledger/core/types';
import { createDispatcher, formatAlert, type Alert, type Sender } from './alerts';
import { AlertThrottle } from './throttle';

export function trackingEvent(type: 'ENTER_TRACKING' | 'EXIT_TRACKING', address: string, time: number): TrackerEvent {
  return { type, address, coin: null, side: null, sizeUsd: null, prevSzi: null, newSzi: null,
    leverage: null, entryPx: null, pnl: null, time };
}

/**
 * Alertes d'une découverte. Quand rien n'était suivi avant (première
 * découverte), on n'envoie pas une alerte par wallet mais un seul résumé ;
 * les événements restent enregistrés et publiés.
 */
export function planDiscoveryAlerts(
  r: { trackedBefore: number; entered: string[]; exited: string[]; wsCount: number; pollCount: number },
  dashboardUrl: string,
): { alertPerWallet: boolean; summary: Alert | null } {
  if (r.trackedBefore > 0 || r.entered.length === 0) return { alertPerWallet: true, summary: null };
  const n = r.wsCount + r.pollCount;
  return {
    alertPerWallet: false,
    summary: {
      title: `⭐️ Suivi initialisé : ${n} wallets (${r.wsCount} en WebSocket, ${r.pollCount} en polling)`,
      body: `→ ${dashboardUrl}/wallets`,
      priority: 'default',
    },
  };
}

export type EventSink = ((ev: TrackerEvent, opts?: { alert?: boolean }) => Promise<StoredEvent>) & { stop(): void };

/**
 * Plus grosse des deux positions, avant ou après le mouvement. `sizeUsd` porte la
 * position après (ou avant pour une clôture) : on en tire le prix pour valoriser l'autre.
 */
export function notionalAtStake(ev: TrackerEvent): number {
  const size = ev.sizeUsd ?? 0;
  const after = Math.abs(ev.newSzi ?? 0);
  if (after === 0) return size;
  return Math.max(size, Math.abs(ev.prevSzi ?? 0) * (size / after));
}

export function createEventSink(deps: {
  db: Db;
  minNotionalUsd: number;
  dashboardUrl: string;
  senders: Sender[];
  /** Envoi des alertes ; par défaut une file par canal sur `senders`. */
  dispatch?: (alert: Alert) => Promise<boolean>;
  publish: (msg: StreamMessage) => void;
  log?: (m: string) => void;
  /** Espacement des alertes de renforcement / allègement (par wallet et crypto). */
  throttle?: { cooldownMs: number; threshold: number; minChange?: number };
}): EventSink {
  const log = deps.log ?? console.error;
  const dispatch = deps.dispatch ?? (deps.senders.length > 0 ? createDispatcher(deps.senders, { log }) : null);
  const infoOf = (address: string): WalletInfo => {
    const w = getWallet(deps.db, address);
    return { rank: w?.rank ?? null, score: w?.score ?? null, mode: w?.mode ?? null, metrics: w?.metrics ?? null };
  };
  const throttle = deps.throttle
    ? new AlertThrottle({
      ...deps.throttle,
      send: (summary) => {
        if (dispatch) void dispatch(formatAlert(summary, infoOf(summary.address), deps.dashboardUrl));
      },
    })
    : null;
  const sink = async (ev: TrackerEvent, opts: { alert?: boolean } = {}) => {
    const info = infoOf(ev.address);
    const isTracking = ev.type === 'ENTER_TRACKING' || ev.type === 'EXIT_TRACKING';
    const shouldAlert = opts.alert !== false && (isTracking || notionalAtStake(ev) >= deps.minNotionalUsd)
      && (isTracking || !throttle || throttle.offer(ev));
    const stored = insertEvent(deps.db, ev, shouldAlert);
    try {
      deps.publish({ kind: 'event', event: stored });
    } catch (e) {
      log(`publication impossible : ${e instanceof Error ? e.message : String(e)}`);
    }
    if (shouldAlert && dispatch) await dispatch(formatAlert(ev, info, deps.dashboardUrl));
    return stored;
  };
  return Object.assign(sink, { stop: () => throttle?.stop() });
}
