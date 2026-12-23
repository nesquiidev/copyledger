import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StreamMessage } from '@copyledger/core/types';

const ADDRESS = /^0x[0-9a-f]{40}$/;
const MAX_BODY = 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

class BodyTooLarge extends Error {}

/** Machine locale, ou l'adresse privée déclarée du dashboard (en https quand le schéma est connu). */
function isAllowed(value: string | undefined, withScheme: boolean, dashboardHost: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(withScheme ? value : `http://${value}`);
    if (LOCAL_HOSTS.has(url.hostname)) return true;
    return !!dashboardHost && url.hostname === dashboardHost && (!withScheme || url.protocol === 'https:');
  } catch {
    return false;
  }
}

/**
 * Requête relayée par un proxy ou un tunnel : l'en-tête Host, que le visiteur choisit, ne prouve plus rien. Elle ne passe que
 * par `tailscale serve`, qui ajoute lui-même l'identité de l'appareil ; jamais par Funnel, ouvert à tout Internet.
 */
function isTrustedRelay(req: IncomingMessage, dashboardHost: string | undefined): boolean {
  const h = req.headers;
  const relayed = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'tailscale-funnel-request', 'tailscale-user-login'].some((k) => h[k] !== undefined);
  if (!relayed) return true;
  if (h['tailscale-funnel-request'] !== undefined || !h['tailscale-user-login'] || !dashboardHost) return false;
  return h.host?.split(':')[0] === dashboardHost;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyTooLarge();
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    return null;
  }
}

function send(res: ServerResponse, cors: Record<string, string>, status: number, body?: unknown): void {
  res.writeHead(status, { ...cors, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) });
  res.end(body !== undefined ? JSON.stringify(body) : undefined);
}

export async function startServer(deps: {
  port: number;
  onPin: (address: string, pinned: boolean) => void;
  onRunDiscovery: () => void;
  health: () => unknown;
  /** Annule un changement de l'agent de veille ; absent, la route répond 404. */
  onWatchCancel?: (account: string | null, id: number) => { ok: true } | { ok: false; error: string };
  /** Nom privé (réseau Tailscale) sous lequel le dashboard est aussi servi ; absent, seule la machine locale est acceptée. */
  dashboardHost?: string;
}): Promise<{ port: number; broadcast(msg: StreamMessage): void; close(): Promise<void> }> {
  const clients = new Set<ServerResponse>();

  const handle = async (req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'OPTIONS') return send(res, cors, 204);

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, cors, 200, deps.health());

    const pin = url.pathname.match(/^\/wallets\/([^/]+)\/pin$/);
    if (req.method === 'POST' && pin) {
      const address = decodeURIComponent(pin[1]!).toLowerCase();
      if (!ADDRESS.test(address)) return send(res, cors, 404, { error: 'adresse invalide' });
      const body = (await readJson(req)) as { pinned?: unknown } | null;
      if (typeof body?.pinned !== 'boolean') return send(res, cors, 400, { error: 'pinned (booléen) attendu' });
      deps.onPin(address, body.pinned);
      return send(res, cors, 204);
    }
    if (req.method === 'POST' && url.pathname === '/discovery/run') {
      deps.onRunDiscovery();
      return send(res, cors, 202, { started: true });
    }
    if (req.method === 'POST' && url.pathname === '/copy/watch/cancel') {
      if (!deps.onWatchCancel) return send(res, cors, 404, { error: 'veille indisponible' });
      const body = (await readJson(req)) as { account?: unknown; id?: unknown } | null;
      const account = body?.account;
      const id = body?.id;
      if ((account !== null && typeof account !== 'string') || typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        return send(res, cors, 400, { error: 'account (texte ou null) et id (entier) attendus' });
      }
      const result = deps.onWatchCancel(account, id);
      return result.ok ? send(res, cors, 204) : send(res, cors, 409, { error: result.error });
    }
    send(res, cors, 404, { error: 'introuvable' });
  };

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };
    try {
      if (!isTrustedRelay(req, deps.dashboardHost) || !isAllowed(req.headers.host, false, deps.dashboardHost) || (origin !== undefined && !isAllowed(origin, true, deps.dashboardHost))) {
        return send(res, cors, 403, { error: 'origine refusée' });
      }
      if (origin !== undefined) cors['Access-Control-Allow-Origin'] = origin;
      await handle(req, res, cors);
    } catch (e) {
      if (res.headersSent) return void res.end();
      if (e instanceof URIError) return send(res, cors, 400, { error: 'adresse mal encodée' });
      if (e instanceof BodyTooLarge) {
        res.setHeader('Connection', 'close');
        return send(res, cors, 413, { error: 'corps trop volumineux' });
      }
      send(res, cors, 500, { error: 'erreur interne' });
    }
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 25_000);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(deps.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    clearInterval(heartbeat);
    throw e;
  }

  return {
    port: (server.address() as AddressInfo).port,
    broadcast(msg) {
      const line = `data: ${JSON.stringify(msg)}\n\n`;
      for (const c of clients) c.write(line);
    },
    close() {
      clearInterval(heartbeat);
      for (const c of clients) c.end();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
