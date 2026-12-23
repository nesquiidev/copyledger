import { writeFileSync } from 'node:fs';
import { ExchangeClient, HttpTransport } from '@nktkas/hyperliquid';
import { privateKeyToAccount } from 'viem/accounts';
import { accountCopyConfig, describeLocalOverrides, loadConfig, localOverrides } from '@copyledger/core/config';
import {
  getLastDiscoveryTime, getTrackedWallets, openDb, replacePositions, setPinned, trackManually,
} from '@copyledger/core/db';
import { InfoClient, RateLimiter } from '@copyledger/core/hyperliquid';
import type { TrackerEvent } from '@copyledger/core/types';
import { createDispatcher, sendersFromEnv } from './alerts';
import { Aggregator } from './diff';
import { discoveryDue, runDiscovery } from './discovery';
import { measureOutcomes } from './outcomes';
import { createClaudeRunner } from './claude-runner';
import { CopyService } from './copy';
import { accountEnabled, createLiveDeps } from './live-setup';
import { fromRoot, loadRootEnv } from './paths';
import { createPositionWriter } from './position-writer';
import { Poller } from './poller';
import { PositionBook } from './position-book';
import { Refresher } from './refresher';
import { startServer } from './server';
import { createEventSink, planDiscoveryAlerts, trackingEvent } from './sink';
import { WsTracker, type WebSocketLike } from './ws-tracker';

/** Relecture périodique des wallets WebSocket (10 × 2 pts toutes les 30 s ≈ 40 pts/min). */
const WS_REFRESH_MS = 30_000;
/** Poids API d'un clearinghouseState. */
const STATE_WEIGHT = 2;
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

loadRootEnv();
const cfg = loadConfig(fromRoot('config/scoring.yaml'));
const localNote = describeLocalOverrides(localOverrides(fromRoot('config/scoring.yaml')));
if (localNote) log(localNote);
const db = openDb(fromRoot(process.env.DB_PATH ?? 'data/copyledger.db'));
const TESTNET_INFO_URL = 'https://api.hyperliquid-testnet.xyz/info';
const client = new InfoClient({ limiter: new RateLimiter({ weightPerMinute: cfg.rateLimit.weightPerMinute }) });

// --- Suivi -----------------------------------------------------------------
/** Positions d'un wallet ; la valeur du compte perps lue au passage sert à dimensionner la copie. */
const fetchState = async (a: string) => {
  const { positions, accountValue } = await client.accountState(a, 'high');
  copies.forEach((c) => c.onAccountValue(a, accountValue));
  return positions;
};
const aggregator = new Aggregator(cfg.alerts.aggregationWindowMs, cfg.alerts.sizeChangeThreshold);
const savePositions = createPositionWriter((a, p, now) => replacePositions(db, a, p, now));
const book = new PositionBook(aggregator, (a, p, now) => {
  savePositions(a, p, now);
  copies.forEach((c) => c.onPositions(a, p));
});

let current = new Set<string>();
let wsAddresses: string[] = [];

const refresher = new Refresher({
  fetchState,
  apply: (a, p, now) => book.update(a, p, now),
  isTracked: (a) => current.has(a),
  onError: (a, err) => log(`lecture ${a} échouée : ${(err as Error).message}`),
});
const scheduleRefresh = (address: string) => refresher.schedule(address);

const ws = new WsTracker({
  createSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
  onFill: (address, fill) => {
    copies.forEach((c) => c.onFill(address, fill.coin, fill.time));
    if (fill.liquidatedUser === address) aggregator.markLiquidation(address, fill.coin, Date.now());
    scheduleRefresh(address);
  },
  onConnected: (addresses) => addresses.forEach(scheduleRefresh),
  log,
});

const poller = new Poller({
  fetchState,
  onState: (a, p, now) => { if (current.has(a)) book.update(a, p, now); },
  onError: (a, err) => log(`polling ${a} : ${(err as Error).message}`),
  targetIntervalMs: cfg.polling.targetIntervalMs,
  weightPerRequest: STATE_WEIGHT,
  weightPerMinute: cfg.rateLimit.weightPerMinute,
});

function applyTracking(): { ws: number; poll: number } {
  const rows = getTrackedWallets(db);
  // Sortie douce : un trader qui a quitté le top 10 mais dont on garde les copies reste relevé (polling) tant qu'il n'a pas tout fermé.
  const inRows = new Set(rows.map((r) => r.address));
  const retiring = [...new Set(copies.flatMap((c) => c.retiringAddresses()))].filter((a) => !inRows.has(a));
  const next = new Set([...inRows, ...retiring]);
  for (const a of current) if (!next.has(a)) book.forget(a);
  const previous = current;
  current = next;
  const wsList = rows.filter((r) => r.mode === 'ws').map((r) => r.address);
  for (const a of wsList) if (!previous.has(a)) scheduleRefresh(a);
  const pollList = [...rows.filter((r) => r.mode === 'poll').map((r) => r.address), ...retiring];
  wsAddresses = wsList;
  ws.setAddresses(wsList);
  poller.setAddresses(pollList);
  log(`suivi : ${wsList.length} en WebSocket, ${pollList.length} en polling (cycle ${poller.cycleIntervalMs() / 1000} s)`);
  return { ws: wsList.length, poll: pollList.length };
}

// --- Serveur, événements, découverte ---------------------------------------
let discovering = false;
let measuring = false;
/** Dernière tentative de découverte et échecs d'affilée, pour espacer les nouveaux essais. */
let lastDiscoveryAttempt: number | null = null;
let discoveryFailures = 0;

const server = await startServer({
  port: cfg.server.port,
  dashboardHost: process.env.DASHBOARD_HOST,
  onPin: (address, pinned) => {
    const now = Date.now();
    setPinned(db, address, pinned, now);
    if (pinned) trackManually(db, address, now);
    applyTracking();
  },
  onRunDiscovery: () => void discover(),
  health: () => ({
    wsConnected: ws.isConnected(),
    tracked: current.size,
    discovering,
    lastDiscovery: getLastDiscoveryTime(db),
  }),
  // `copies` est déclaré plus bas mais n'est lu qu'au moment d'une requête.
  onWatchCancel: (account, id) => {
    const svc = copies.find((c) => c.accountId === account);
    return svc ? svc.cancelWatch(id) : { ok: false, error: 'compte inconnu' };
  },
});
log(`serveur sur http://127.0.0.1:${server.port}`);

const senders = sendersFromEnv(process.env, log);
const dispatch = createDispatcher(senders, { log });
const sup = cfg.copy.supervisor;
/** Comptes supplémentaires réellement créés : un compte réel en mode off n'a ni service ni base. */
const extraAccounts = cfg.copy.extraAccounts.filter(accountEnabled);
const agentNeeded = sup.mode !== 'off' || extraAccounts.some((a) => a.supervisor.mode !== 'off');
const runClaude = cfg.copy.enabled && agentNeeded
  ? createClaudeRunner({ claudePath: sup.claudePath, model: sup.model, cwd: fromRoot('data/agent') })
  : undefined;
if (runClaude) {
  log(`agent superviseur : mode ${sup.mode}, modèle ${sup.model}`);
  for (const a of extraAccounts) log(`agent superviseur [${a.label}] : mode ${a.supervisor.mode}`);
}
const watchCfg = cfg.copy.watch;
/** La veille ne tourne que sur un compte de démonstration : un bloc `live` (blanc, réel, testnet) l'exclut. */
const watchAccounts = extraAccounts.filter((a) => a.live === undefined && a.watch.mode !== 'off');
const watchNeeded = cfg.copy.enabled && (watchCfg.mode !== 'off' || watchAccounts.length > 0);
const runWatch = watchNeeded
  ? createClaudeRunner({ claudePath: watchCfg.claudePath, model: watchCfg.modelWatch, cwd: fromRoot('data/agent') })
  : undefined;
const runValidate = watchNeeded
  ? createClaudeRunner({ claudePath: watchCfg.claudePath, model: watchCfg.modelValidator, cwd: fromRoot('data/agent') })
  : undefined;
if (watchNeeded) {
  if (watchCfg.mode !== 'off') log(`agent de veille : mode ${watchCfg.mode}, ${watchCfg.modelWatch} propose, ${watchCfg.modelValidator} valide`);
  for (const a of watchAccounts) log(`agent de veille [${a.label}] : mode ${a.watch.mode}`);
}
const copyDeps = {
  db, dispatch, dashboardUrl: cfg.server.dashboardUrl,
  fetchMids: () => client.allMids('high'),
  fetchBook: (coin: string) => client.l2Book(coin, 'high'),
  fetchMarkets: () => client.marketsAndCtxs('low'),
  fetchDayPnl: (address: string, since: number) => client.dayPnl(address, since),
};
/** Compte principal, puis un service par compte supplémentaire (sa propre base, son propre agent), côte à côte. */
const copies: CopyService[] = cfg.copy.enabled
  ? [
    new CopyService({ ...copyDeps, cfg: cfg.copy, log, runClaude, runWatch, runValidate }),
    ...extraAccounts.flatMap((a) => {
      const testnet = a.live?.network === 'testnet';
      // Réseau de test : état, marchés, prix et ordres sur le testnet ; traders et carnets copiés restent ceux du vrai marché.
      const venueClient = testnet ? new InfoClient({ limiter: new RateLimiter({ weightPerMinute: cfg.rateLimit.weightPerMinute }), infoUrl: TESTNET_INFO_URL }) : client;
      const live = createLiveDeps(a, {
        env: process.env, log, fetchState: (addr) => venueClient.accountState(addr, 'high'),
        makeExchange: (key) => new ExchangeClient({ transport: new HttpTransport({ isTestnet: testnet }), wallet: privateKeyToAccount(key) }),
        ...(testnet ? { venue: {
          markets: async () => (await venueClient.marketsAndCtxs('high')).markets,
          mids: () => venueClient.allMids('high'),
        } } : {}),
      });
      if (live === null) return [];
      return [new CopyService({
        ...copyDeps,
        store: openDb(fromRoot(`data/copy-${a.id}.db`)),
        cfg: accountCopyConfig(cfg.copy, a),
        runClaude,
        runWatch,
        runValidate,
        account: { id: a.id, label: a.label },
        log: (m) => log(`[${a.label}] ${m}`),
        live,
      })];
    }),
  ]
  : [];
const sink = createEventSink({
  db,
  minNotionalUsd: cfg.alerts.minNotionalUsd,
  dashboardUrl: cfg.server.dashboardUrl,
  senders,
  throttle: {
    cooldownMs: cfg.alerts.cooldownMinutes * 60_000,
    threshold: Math.max(cfg.alerts.sizeChangeThreshold, cfg.alerts.adjustMinChange),
    minChange: cfg.alerts.adjustMinChange,
  },
  dispatch,
  publish: (msg) => server.broadcast(msg),
  log,
});
const emit = (ev: TrackerEvent, alert = true) => {
  log(`${ev.type} ${ev.side ?? ''} ${ev.coin ?? ''} ${ev.address}`);
  sink(ev, { alert }).catch((err) => log(`événement perdu : ${(err as Error).message}`));
};

const timers: ReturnType<typeof setInterval>[] = [];
timers.push(setInterval(() => aggregator.flush(Date.now()).forEach((ev) => emit(ev)), 1000));

async function discover(): Promise<void> {
  if (discovering) return;
  discovering = true;
  lastDiscoveryAttempt = Date.now();
  try {
    const trackedBefore = current.size;
    const r = await runDiscovery({
      client, db, cfg, log,
      onAnalysed: (a) => writeFileSync(fromRoot('data/last-discovery.json'), JSON.stringify(a, null, 2)),
    });
    discoveryFailures = 0;
    // D'abord la copie (elle repère les traders sortants à conserver), ensuite le suivi (qui doit encore les relever).
    copies.forEach((c) => c.setTop(getTrackedWallets(db)));
    const counts = applyTracking();
    const now = Date.now();
    const plan = planDiscoveryAlerts(
      { trackedBefore, entered: r.entered, exited: r.exited, wsCount: counts.ws, pollCount: counts.poll },
      cfg.server.dashboardUrl,
    );
    r.entered.forEach((a) => emit(trackingEvent('ENTER_TRACKING', a, now), plan.alertPerWallet));
    r.exited.forEach((a) => emit(trackingEvent('EXIT_TRACKING', a, now), plan.alertPerWallet));
    if (plan.summary && senders.length > 0) {
      dispatch(plan.summary).catch((err) => log(`résumé non envoyé : ${(err as Error).message}`));
    }
  } catch (err) {
    discoveryFailures += 1;
    log(`découverte échouée : ${(err as Error).message}`);
  } finally {
    discovering = false;
  }
}

/** Mesure le ROI à 7 et 14 jours des candidats photographiés par la découverte (validation du score). Rien n'est dû le plus souvent. */
async function measure(): Promise<void> {
  if (measuring) return;
  measuring = true;
  try {
    await measureOutcomes({ client, db, log });
  } catch (err) {
    log(`mesure des candidats échouée : ${(err as Error).message}`);
  } finally {
    measuring = false;
  }
}

const discoverIfDue = (): void => {
  if (discoveryDue({ now: Date.now(), lastSuccess: getLastDiscoveryTime(db), lastAttempt: lastDiscoveryAttempt, failures: discoveryFailures })) void discover();
};

// --- Démarrage ---------------------------------------------------------------
applyTracking();
copies.forEach((c) => c.setTop(getTrackedWallets(db)));
copies.forEach((c) => c.start());
ws.start();
void poller.start();
discoverIfDue();
timers.push(setInterval(discoverIfDue, 3_600_000));
void measure();
timers.push(setInterval(() => void measure(), 3_600_000));
timers.push(setInterval(() => wsAddresses.forEach(scheduleRefresh), WS_REFRESH_MS));

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  log('arrêt');
  timers.forEach(clearInterval);
  ws.stop();
  poller.stop();
  aggregator.drain(Date.now()).forEach((ev) => emit(ev));
  copies.forEach((c) => c.stop());
  await Promise.all(copies.map((c) => c.idle()));
  sink.stop();
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
