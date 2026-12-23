import { describe, expect, it, vi } from 'vitest';
import { InfoClient } from '../src/hyperliquid/client';
import { RateLimiter } from '../src/hyperliquid/rate-limiter';

const limiter = () => new RateLimiter({ weightPerMinute: 1e9 });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const rawFill = (time: number) => ({
  coin: 'BTC', px: '1', sz: '1', side: 'B', time, startPosition: '0', dir: 'Open Long',
  closedPnl: '0', fee: '0', feeToken: 'USDC',
});

describe('InfoClient', () => {
  it('lit clearinghouseState en POST', async () => {
    const fetch = vi.fn(async () => json({ assetPositions: [] }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.clearinghouseState('0xa')).toEqual([]);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.hyperliquid.xyz/info');
    expect(JSON.parse(init.body as string)).toEqual({ type: 'clearinghouseState', user: '0xa' });
  });

  it('allMids ignore les prix non finis ou nuls', async () => {
    const fetch = vi.fn(async () => json({ BTC: '50000', BAD: 'abc', ZERO: '0' }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.allMids()).toEqual({ BTC: 50000 });
  });

  it('réessaie après un 429', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({}, 429))
      .mockResolvedValueOnce(json({ assetPositions: [] }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch, penaltyMs: 0 });
    await c.clearinghouseState('0xa');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('abandonne une requête bloquée après timeoutMs', async () => {
    const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
    const fetch = vi.fn(hang);
    const c = new InfoClient({
      limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch, timeoutMs: 20, networkRetryMs: 0,
    });
    await expect(c.clearinghouseState('0xa')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('réessaie après une erreur réseau', async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json({ assetPositions: [] }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch, networkRetryMs: 0 });
    expect(await c.clearinghouseState('0xa')).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('recentFills demande userFills et trie du plus ancien au plus récent', async () => {
    const fetch = vi.fn(async () => json([rawFill(30), rawFill(10), rawFill(20)]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect((await c.recentFills('0xa')).map((f) => f.time)).toEqual([10, 20, 30]);
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ type: 'userFills', user: '0xa' });
  });

  it('portfolio lit la fenêtre demandée', async () => {
    const win = (v: string) => ({ accountValueHistory: [[1, v]], pnlHistory: [[1, '0']], vlm: '0' });
    const fetch = vi.fn(async () => json([['perpAllTime', win('100')], ['perpMonth', win('50')]]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect((await c.portfolio('0xa')).accountValue[0]!.value).toBe(100);
    expect((await c.portfolio('0xa', 'low', 'perpMonth')).accountValue[0]!.value).toBe(50);
  });

  it('allMids lit les prix moyens en nombres', async () => {
    const fetch = vi.fn(async () => json({ BTC: '50000.5', ETH: '3000', '@107': '1.2' }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.allMids()).toEqual({ BTC: 50000.5, ETH: 3000, '@107': 1.2 });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ type: 'allMids' });
  });

  it('lève une erreur sur un autre statut HTTP', async () => {
    const fetch = vi.fn(async () => json({}, 500));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(c.clearinghouseState('0xa')).rejects.toThrow('HTTP 500');
  });

  it('pagine les fills tant qu’une page est pleine', async () => {
    const page1 = Array.from({ length: 2000 }, (_, i) => rawFill(i + 1));
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page1))
      .mockResolvedValueOnce(json([rawFill(3000)]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    const fills = await c.fillsSince('0xa', 0, 3);
    expect(fills).toHaveLength(2000);
    const second = JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(second.startTime).toBe(2000);
  });

  it('ne perd ni ne duplique les fills partageant la milliseconde de fin de page', async () => {
    const T = 5000;
    const page1 = [...Array.from({ length: 1997 }, (_, i) => rawFill(i + 1)), rawFill(T), rawFill(T), rawFill(T)];
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page1))
      .mockResolvedValueOnce(json([rawFill(T), rawFill(T), rawFill(T), rawFill(6000)]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    const fills = await c.fillsSince('0xa', 0, 3);
    expect(fills).toHaveLength(2001);
    expect(fills.filter((f) => f.time === T)).toHaveLength(3);
    const second = JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(second.startTime).toBe(T);
  });

  it('avance quand toute une page pleine partage la même milliseconde', async () => {
    const page = Array.from({ length: 2000 }, () => rawFill(7));
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page))
      .mockResolvedValueOnce(json([]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.fillsSince('0xa', 0, 3)).toHaveLength(2000);
    const second = JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(second.startTime).toBe(8);
  });

  it('respecte maxPages', async () => {
    const page = Array.from({ length: 2000 }, (_, i) => rawFill(i + 1));
    const fetch = vi.fn(async () => json(page));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    await c.fillsSince('0xa', 0, 2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('lit un carnet l2Book en POST', async () => {
    const fetch = vi.fn(async () => json({ coin: 'BTC', time: 1, levels: [[{ px: '99', sz: '1', n: 1 }], [{ px: '101', sz: '2', n: 1 }]] }));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.l2Book('BTC')).toEqual({ bids: [{ px: 99, sz: 1 }], asks: [{ px: 101, sz: 2 }] });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ type: 'l2Book', coin: 'BTC' });
  });

  it('lit metaAndAssetCtxs en POST', async () => {
    const fetch = vi.fn(async () => json([{ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] },
      [{ funding: '0.00001', oraclePx: '100', markPx: '100' }]]));
    const c = new InfoClient({ limiter: limiter(), fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await c.marketsAndCtxs()).toEqual({
      markets: { BTC: { szDecimals: 5, maxLeverage: 40, asset: 0 } }, ctxs: { BTC: { funding: 0.00001, oraclePx: 100, markPx: 100 } },
    });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ type: 'metaAndAssetCtxs' });
  });
});
