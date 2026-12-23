import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from 'node:http';
import { startServer } from '../src/server';

const ADDR = '0x' + 'ab'.repeat(20);
let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function boot() {
  const onPin = vi.fn();
  const onRunDiscovery = vi.fn();
  const s = await startServer({ port: 0, onPin, onRunDiscovery, health: () => ({ ok: true }) });
  close = s.close;
  return { s, onPin, onRunDiscovery, base: `http://127.0.0.1:${s.port}` };
}

describe('server', () => {
  it('répond à /health', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/health`);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('pousse les messages aux clients SSE', async () => {
    const { s, base } = await boot();
    const ac = new AbortController();
    const res = await fetch(`${base}/events`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    expect(dec.decode((await reader.read()).value)).toContain(': connected');
    const event = { id: 1, alerted: true } as never;
    s.broadcast({ kind: 'event', event });
    expect(dec.decode((await reader.read()).value)).toBe(`data: ${JSON.stringify({ kind: 'event', event })}\n\n`);
    ac.abort();
  });

  it('épingle un wallet et relance la découverte', async () => {
    const { base, onPin, onRunDiscovery } = await boot();
    const pin = await fetch(`${base}/wallets/0x${'AB'.repeat(20)}/pin`, { method: 'POST', body: JSON.stringify({ pinned: true }) });
    expect(pin.status).toBe(204);
    expect(onPin).toHaveBeenCalledWith(ADDR, true);
    expect((await fetch(`${base}/discovery/run`, { method: 'POST' })).status).toBe(202);
    expect(onRunDiscovery).toHaveBeenCalled();
  });

  it('refuse une adresse ou un corps invalide, et renvoie 404 sinon', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/wallets/xyz/pin`, { method: 'POST', body: '{"pinned":true}' })).status).toBe(404);
    expect((await fetch(`${base}/wallets/${ADDR}/pin`, { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('répond 400 à une URL mal encodée sans planter', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/wallets/%E0%A4%A/pin`, { method: 'POST', body: '{"pinned":true}' })).status).toBe(400);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it('refuse une origine non locale et reflète une origine locale', async () => {
    const { base, onPin } = await boot();
    const bad = await fetch(`${base}/wallets/${ADDR}/pin`, { method: 'POST', body: '{"pinned":true}', headers: { Origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    expect(onPin).not.toHaveBeenCalled();
    expect((await fetch(`${base}/events`, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await fetch(`${base}/health`, { method: 'OPTIONS', headers: { Origin: 'http://evil.example' } })).status).toBe(403);
    const ok = await fetch(`${base}/health`, { headers: { Origin: 'http://localhost:3000' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(ok.headers.get('vary')).toContain('Origin');
  });

  it('refuse un en-tête Host non local', async () => {
    const { s } = await boot();
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: s.port, path: '/health', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on('error', reject);
      r.end();
    });
    expect(status).toBe(403);
  });

  it('refuse un corps de plus de 1 Ko', async () => {
    const { base, onPin } = await boot();
    const res = await fetch(`${base}/wallets/${ADDR}/pin`, { method: 'POST', body: JSON.stringify({ pinned: true, pad: 'x'.repeat(2000) }) });
    expect(res.status).toBe(413);
    expect(onPin).not.toHaveBeenCalled();
  });

  it('rejette si le port est déjà utilisé', async () => {
    const { s } = await boot();
    await expect(startServer({ port: s.port, onPin: vi.fn(), onRunDiscovery: vi.fn(), health: () => ({}) })).rejects.toThrow();
  });
});
