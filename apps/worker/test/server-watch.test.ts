import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../src/server';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

async function start(onWatchCancel?: (account: string | null, id: number) => { ok: true } | { ok: false; error: string }) {
  const s = await startServer({ port: 0, onPin: () => {}, onRunDiscovery: () => {}, health: () => ({}), onWatchCancel });
  closers.push(s.close);
  return `http://127.0.0.1:${s.port}`;
}
const post = (url: string, body: unknown) =>
  fetch(`${url}/copy/watch/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /copy/watch/cancel', () => {
  it('appelle le rappel avec le compte et l’identifiant, 204 si l’annulation réussit', async () => {
    const cb = vi.fn(() => ({ ok: true as const }));
    const url = await start(cb);
    expect((await post(url, { account: '100', id: 7 })).status).toBe(204);
    expect((await post(url, { account: null, id: 8 })).status).toBe(204);
    expect(cb.mock.calls).toEqual([['100', 7], [null, 8]]);
  });

  it('409 avec la cause quand l’annulation est refusée', async () => {
    const url = await start(() => ({ ok: false, error: 'rien à annuler' }));
    const res = await post(url, { account: null, id: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'rien à annuler' });
  });

  it('400 pour un corps invalide, 404 sans rappel', async () => {
    const url = await start(() => ({ ok: true }));
    expect((await post(url, { account: 5, id: 1 })).status).toBe(400);
    expect((await post(url, { account: null, id: 'x' })).status).toBe(400);
    expect((await post(url, { account: null, id: 1.5 })).status).toBe(400);
    const none = await start();
    expect((await post(none, { account: null, id: 1 })).status).toBe(404);
  });
});
