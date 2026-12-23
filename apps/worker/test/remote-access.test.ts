import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceLogFile } from '../src/paths';
import { startServer } from '../src/server';

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function boot(dashboardHost?: string) {
  const onRunDiscovery = vi.fn();
  const s = await startServer({ port: 0, onPin: vi.fn(), onRunDiscovery, health: () => ({ ok: true }), dashboardHost });
  close = s.close;
  const call = (host: string, origin?: string) => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: s.port, path: '/discovery/run', method: 'POST', headers: { host, ...(origin ? { origin } : {}) } },
      (res) => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject);
    req.end();
  });
  return { call, onRunDiscovery };
}

describe('dashboard sur une adresse privée', () => {
  const HOST = 'copyledger.exemple.ts.net';

  it('accepte l\'adresse déclarée, et seulement elle', async () => {
    const { call, onRunDiscovery } = await boot(HOST);
    expect(await call(HOST, `https://${HOST}`)).toBe(202);
    expect(await call('127.0.0.1', 'http://localhost:3000')).toBe(202);
    expect(onRunDiscovery).toHaveBeenCalledTimes(2);
    expect(await call(HOST, 'https://autre.exemple.ts.net')).toBe(403);
    expect(await call(`x.${HOST}`)).toBe(403);
    expect(await call(HOST, `https://${HOST}.pirate.com`)).toBe(403);
    expect(onRunDiscovery).toHaveBeenCalledTimes(2);
  });

  it('exige https pour l\'origine déclarée', async () => {
    const { call } = await boot(HOST);
    expect(await call(HOST, `http://${HOST}`)).toBe(403);
  });

  it('sans adresse déclarée (ou vide), reste réservé à la machine', async () => {
    for (const h of [undefined, '']) {
      const { call } = await boot(h);
      expect(await call(HOST, `https://${HOST}`)).toBe(403);
      await close?.();
      close = null;
    }
  });
});

describe('requêtes relayées par un tunnel ou un proxy', () => {
  const HOST = 'copyledger.exemple.ts.net';
  const status = async (headers: Record<string, string>, path = '/health', method = 'GET') => {
    const s = await startServer({ port: 0, dashboardHost: HOST, onPin: () => {}, onRunDiscovery: () => {}, health: () => ({ ok: true }) });
    close = s.close;
    return new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.port, path, method, headers }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.end();
    });
  };
  const relayed = { 'x-forwarded-for': '203.0.113.9' };

  it('un en-tête Host local falsifié ne suffit plus', async () => {
    expect(await status({ host: 'localhost', ...relayed })).toBe(403);
    expect(await status({ host: 'localhost', ...relayed }, '/discovery/run', 'POST')).toBe(403);
  });

  it('un accès public (Funnel) est toujours refusé', async () => {
    expect(await status({ host: HOST, ...relayed, 'tailscale-funnel-request': '?1' })).toBe(403);
    expect(await status({ host: HOST, ...relayed })).toBe(403); // aucune identité Tailscale
  });

  it('un appareil du réseau privé passe', async () => {
    expect(await status({ host: HOST, ...relayed, 'tailscale-user-login': 'moi@exemple.fr' })).toBe(200);
  });
});

describe('journal du service', () => {
  it('garde l\'emplacement du Mac, suit la convention Linux ailleurs, et obéit à la variable', () => {
    expect(serviceLogFile('darwin', '/Users/a', {})).toBe('/Users/a/Library/Logs/CopyLedger/copyledger.log');
    expect(serviceLogFile('linux', '/home/a', {})).toBe('/home/a/.local/state/copyledger/copyledger.log');
    expect(serviceLogFile('linux', '/home/a', { COPYLEDGER_LOG: '/var/log/s.log' })).toBe('/var/log/s.log');
  });
});
