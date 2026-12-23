import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDispatcher, dispatchAlert, formatAlert, ntfySender, sendersFromEnv, telegramSender, type Sender } from '../src/alerts';
import type { TrackerEvent, WalletInfo } from '@copyledger/core/types';

const addr = '0xabcdef0000000000000000000000000000f123';
const ev: TrackerEvent = {
  type: 'OPEN', address: addr, coin: 'BTC', side: 'LONG', sizeUsd: 2_300_000, prevSzi: 0, newSzi: 23,
  leverage: 10, entryPx: 98450, pnl: null, time: 0,
};
const info: WalletInfo = {
  rank: 3, score: 0.87, mode: 'ws',
  metrics: { winRate: 0.64, profitFactor: 2.1, roi30d: 0.38, roiAllTime: 1, maxDrawdown: 0.1,
    tradeCount: 50, avgHoldMinutes: 60, accountValue: 1e6, avgLeverage: 4 },
};

describe('formatAlert', () => {
  it('formate une ouverture du top 10', () => {
    expect(formatAlert(ev, info, 'http://localhost:3000')).toEqual({
      title: '🟢 OPEN LONG BTC — #3 (score 0.87) 0xabcd…f123',
      body: [
        'Taille 2,3 M$ · levier 10× · entrée 98450',
        'Profil : réussite 64 % · profit factor 2,1 · ROI 30 j +38 %',
        `→ http://localhost:3000/wallet/${addr}`,
      ].join('\n'),
      priority: 'high',
    });
  });
  it('formate une clôture d’un wallet épinglé en polling', () => {
    const a = formatAlert({ ...ev, type: 'CLOSE', pnl: -1500 }, { rank: null, score: null, mode: 'poll', metrics: null }, 'http://x');
    expect(a.title).toBe('⚪️ CLOSE LONG BTC — épinglé 0xabcd…f123');
    expect(a.body.split('\n')[1]).toBe('PnL ≈ -1,5 k$');
    expect(a.priority).toBe('default');
  });
  it('formate une entrée dans le suivi', () => {
    const a = formatAlert({ ...ev, type: 'ENTER_TRACKING', coin: null, side: null, sizeUsd: null, leverage: null, entryPx: null },
      info, 'http://x');
    expect(a.title).toBe('⭐️ ENTRE DANS LE SUIVI — #3 (score 0.87) 0xabcd…f123');
  });
});

describe('senders', () => {
  const ok = () => vi.fn(async () => new Response('{}', { status: 200 }));
  it('telegram appelle sendMessage', async () => {
    const fetch = ok();
    await telegramSender({ token: 'T', chatId: '42', fetch }).send({ title: 'A', body: 'B', priority: 'high' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/botT/sendMessage');
    expect(JSON.parse(init.body as string)).toEqual({ chat_id: '42', text: 'A\nB', disable_web_page_preview: true });
  });
  it('ntfy publie en JSON avec la priorité', async () => {
    const fetch = ok();
    await ntfySender({ url: 'https://ntfy.sh/', topic: 'top', fetch }).send({ title: 'A', body: 'B', priority: 'high' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ntfy.sh');
    expect(JSON.parse(init.body as string)).toEqual({ topic: 'top', title: 'A', message: 'B', priority: 4 });
  });
  it('sendersFromEnv n’active que les canaux configurés', () => {
    const log = vi.fn();
    expect(sendersFromEnv({ NTFY_URL: 'https://ntfy.sh', NTFY_TOPIC: 't' }, log).map((s) => s.name)).toEqual(['ntfy']);
    expect(log).toHaveBeenCalled();
  });
});

describe('dispatchAlert', () => {
  const alert = { title: 'A', body: 'B', priority: 'default' as const };
  it('réessaie un canal en échec sans bloquer l’autre', async () => {
    const flaky = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(undefined);
    const dead = vi.fn().mockRejectedValue(new Error('down'));
    const senders: Sender[] = [{ name: 'flaky', send: flaky }, { name: 'dead', send: dead }];
    const log = vi.fn();
    expect(await dispatchAlert(alert, senders, { delayMs: 0, log })).toBe(true);
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(dead).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('dead'));
  });
  it('renvoie false si tout échoue', async () => {
    const dead = vi.fn().mockRejectedValue(new Error('down'));
    expect(await dispatchAlert(alert, [{ name: 'd', send: dead }], { delayMs: 0, log: () => {} })).toBe(false);
  });
  it.each([
    ['essais épuisés', 500, 'HTTP 500'],
    ['attente 429 trop longue', 429, 'HTTP 429, réessayer dans 300 s'],
  ])('abandon (%s) : le journal donne le titre, sans corps, jeton ni chat', async (_cas, status, erreur) => {
    // L'en-tête Retry-After n'est lu que sur un 429.
    const fetch = vi.fn(async () => new Response('', { status, headers: { 'Retry-After': '300' } }));
    const senders = [
      telegramSender({ token: 'JETON', chatId: 'CHAT', fetch }),
      ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch }),
    ];
    const log = vi.fn();
    await dispatchAlert({ title: 'Titre perdu', body: 'CORPS', priority: 'default' }, senders, { retries: 1, log });
    const debut = 'abandonnée après 1 envoi(s) dont 0 attente(s) de limite de débit';
    expect(log.mock.calls.map((c) => c[0]).sort()).toEqual([
      `alerte ntfy ${debut} : ntfy: ${erreur} · alerte « Titre perdu »`,
      `alerte telegram ${debut} : Telegram: ${erreur} · alerte « Titre perdu »`,
    ]);
  });
});

describe('createDispatcher', () => {
  const alert = (n: number) => ({ title: `A${n}`, body: 'B', priority: 'default' as const });
  afterEach(() => { vi.useRealTimers(); });

  it('envoie un message à la fois par canal, espacés de minGapMs', async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const send = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      starts.push(Date.now());
      await new Promise((r) => setTimeout(r, 300));
      inFlight--;
    });
    const dispatch = createDispatcher([{ name: 'telegram', send, minGapMs: 1100 }], { log: () => {} });
    const all = Promise.all([1, 2, 3].map((n) => dispatch(alert(n))));
    await vi.runAllTimersAsync();
    expect(await all).toEqual([true, true, true]);
    expect(maxInFlight).toBe(1);
    expect(send.mock.calls.map((c) => (c as unknown[])[0])).toEqual([alert(1), alert(2), alert(3)]);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1100);
  });

  it('les canaux ont chacun leur file', async () => {
    vi.useFakeTimers();
    const slow = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5000)));
    const fast = vi.fn(async () => {});
    const dispatch = createDispatcher(
      [{ name: 'slow', send: slow, minGapMs: 0 }, { name: 'fast', send: fast, minGapMs: 0 }], { log: () => {} });
    void dispatch(alert(1));
    void dispatch(alert(2));
    await vi.advanceTimersByTimeAsync(10);
    expect(fast).toHaveBeenCalledTimes(2);
    expect(slow).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
  });

  it('respecte le retry_after d’un 429 Telegram avant de réessayer', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 7 } }), { status: 429 }))
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const dispatch = createDispatcher([telegramSender({ token: 'T', chatId: '1', fetch })], { log: () => {} });
    const done = dispatch(alert(1));
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await done).toBe(true);
  });

  it('ntfy 429 sans corps : attend 5 s puis réessaie, sans perdre le message', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const dispatch = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch })], { log: () => {} });
    const done = dispatch(alert(1));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(5); // 4 refus de limite de débit puis l'envoi, avec 3 essais ordinaires intacts
    expect(await done).toBe(true);
  });

  it('en-tête Retry-After respecté ; limite de débit persistante : abandon journalisé', async () => {
    vi.useFakeTimers();
    const header = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '12' } }))
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const d1 = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch: header })], { log: () => {} });
    const done1 = d1(alert(1));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(header).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(header).toHaveBeenCalledTimes(2);
    expect(await done1).toBe(true);

    const log = vi.fn();
    const always = vi.fn(async () => new Response('', { status: 429 }));
    const d2 = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch: always })], { log });
    const done2 = d2(alert(2));
    await vi.runAllTimersAsync();
    expect(await done2).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('limite de débit'));
  });

  it('attentes épuisées : les essais suivants respectent encore le délai du 429 ; un délai de plus de 60 s fait abandonner', async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    const always = vi.fn(async () => { times.push(Date.now()); return new Response('', { status: 429, headers: { 'Retry-After': '9' } }); });
    const d1 = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch: always })], { log: () => {} });
    const done1 = d1(alert(1));
    await vi.runAllTimersAsync();
    expect(await done1).toBe(false);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(9_000);
    expect(times.length).toBe(6 + 1 + 2); // 6 attentes, puis 3 essais ordinaires dont le premier suit la 6e attente

    const long = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '300' } }));
    const log = vi.fn();
    const d2 = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch: long })], { log });
    const done2 = d2(alert(2));
    await vi.runAllTimersAsync();
    expect(await done2).toBe(false);
    expect(long).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('abandonnée'));
  });

  it('un délai dépassé compte comme un échec et la file continue', async () => {
    const hang = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const okFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    let calls = 0;
    const fetch = ((url: string, init?: RequestInit) => (++calls === 1 ? hang(url, init) : okFetch())) as typeof globalThis.fetch;
    const log = vi.fn();
    const sender = { ...ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch, timeoutMs: 20 }), minGapMs: 0 };
    const dispatch = createDispatcher([sender], { retries: 1, log });
    const first = dispatch(alert(1));
    const second = dispatch(alert(2));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ntfy'));
  });

  it('chaque requête d’alerte porte un signal de délai', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
    await telegramSender({ token: 'T', chatId: '1', fetch }).send(alert(1));
    await ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch }).send(alert(1));
    for (const c of fetch.mock.calls) expect((c as unknown as [string, RequestInit])[1].signal).toBeInstanceOf(AbortSignal);
  });

  describe('alerte critique et coupure', () => {
    const critical = { title: 'Stop', body: 'B', priority: 'high' as const, critical: true as const };

    it('réseau coupé 20 min : gardée, puis envoyée une fois au retour avec son heure ; une alerte ordinaire est abandonnée', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 13, 5) });
      let down = true;
      const got: { title: string; body: string }[] = [];
      const send = vi.fn(async (a: { title: string; body: string }) => { if (down) throw new TypeError('fetch failed'); got.push(a); });
      const log = vi.fn();
      const dispatch = createDispatcher([{ name: 'ntfy', send }], { log });
      const results = Promise.all([dispatch(critical), dispatch(alert(1))]);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(await results).toEqual([false, false]);
      expect(log.mock.calls.map((c) => c[0]).filter((m: string) => m.includes('gardée'))).toHaveLength(1);
      down = false;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(got.map((a) => a.title)).toEqual(['Stop']);
      expect(got[0]!.body).toBe('⏱️ Envoi retardé, alerte du 22/12 14:05\nB');
    });

    it('la file continue pendant l’attente', async () => {
      vi.useFakeTimers();
      const send = vi.fn(async (a: { title: string }) => { if (a.title === 'Stop') throw new TypeError('fetch failed'); });
      const dispatch = createDispatcher([{ name: 'ntfy', send }], { log: () => {} });
      const first = dispatch(critical);
      const second = dispatch(alert(1));
      await vi.advanceTimersByTimeAsync(10_000);
      expect([await first, await second]).toEqual([false, true]);
    });

    it('refus définitif (HTTP 401) : pas de nouvel essai ; panne de plus de 24 h : abandon journalisé', async () => {
      vi.useFakeTimers();
      const denied = vi.fn(async () => new Response('', { status: 401 }));
      const d1 = createDispatcher([ntfySender({ url: 'https://ntfy.sh', topic: 't', fetch: denied })], { log: () => {} });
      void d1(critical);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(denied).toHaveBeenCalledTimes(3);
      const log = vi.fn();
      const dead = vi.fn(async () => { throw new TypeError('fetch failed'); });
      void createDispatcher([{ name: 'ntfy', send: dead }], { log })(critical);
      await vi.advanceTimersByTimeAsync(25 * 3_600_000);
      const calls = dead.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(dead).toHaveBeenCalledTimes(calls);
      expect(log.mock.calls.at(-1)![0]).toMatch(/abandonnée après .*« Stop »/);
    });
  });

  it('espacements par défaut : Telegram 1,1 s, ntfy 200 ms', () => {
    expect(telegramSender({ token: 'T', chatId: '1' }).minGapMs).toBe(1100);
    expect(ntfySender({ url: 'https://ntfy.sh', topic: 't' }).minGapMs).toBe(200);
  });
});
