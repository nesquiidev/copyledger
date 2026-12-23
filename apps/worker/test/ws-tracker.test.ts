import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsTracker, type WebSocketLike } from '../src/ws-tracker';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; this.onclose?.({}); }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

const rawFill = { coin: 'BTC', px: '1', sz: '1', side: 'B', time: 1, startPosition: '0', dir: 'Open Long',
  closedPnl: '0', fee: '0', feeToken: 'USDC' };

let sockets: FakeSocket[];
function make(extra: Partial<ConstructorParameters<typeof WsTracker>[0]> = {}) {
  sockets = [];
  const onFill = vi.fn();
  const onConnected = vi.fn();
  const t = new WsTracker({
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    onFill, onConnected, log: () => {}, ...extra,
  });
  return { t, onFill, onConnected };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('WsTracker', () => {
  it('s’abonne aux adresses à l’ouverture et prévient', () => {
    const { t, onConnected } = make();
    t.setAddresses(['0xa', '0xb']);
    t.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([
      { method: 'subscribe', subscription: { type: 'userFills', user: '0xa' } },
      { method: 'subscribe', subscription: { type: 'userFills', user: '0xb' } },
    ]);
    expect(onConnected).toHaveBeenCalledWith(['0xa', '0xb']);
    expect(t.isConnected()).toBe(true);
  });

  it('transmet les fills en direct et ignore le snapshot', () => {
    const { t, onFill } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    sockets[0]!.receive({ channel: 'userFills', data: { isSnapshot: true, user: '0xA', fills: [rawFill] } });
    sockets[0]!.receive({ channel: 'userFills', data: { user: '0xA', fills: [rawFill] } });
    sockets[0]!.receive({ channel: 'pong' });
    expect(onFill).toHaveBeenCalledTimes(1);
    expect(onFill.mock.calls[0]![0]).toBe('0xa');
    expect(onFill.mock.calls[0]![1]).toMatchObject({ coin: 'BTC', side: 'B' });
  });

  it('met à jour les abonnements à chaud', () => {
    const { t } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    sockets[0]!.sent = [];
    t.setAddresses(['0xb']);
    expect(sockets[0]!.sent).toEqual([
      { method: 'unsubscribe', subscription: { type: 'userFills', user: '0xa' } },
      { method: 'subscribe', subscription: { type: 'userFills', user: '0xb' } },
    ]);
  });

  it('se reconnecte avec une attente croissante et envoie des pings', async () => {
    const { t, onConnected } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]!.sent).toContainEqual({ method: 'ping' });
    sockets[0]!.close();
    expect(t.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(onConnected).toHaveBeenCalledTimes(2);
    t.stop();
  });

  it('un onFill qui lève n’empêche pas les fills suivants du même message', () => {
    const onFill = vi.fn().mockImplementationOnce(() => { throw new Error('boom'); });
    const log = vi.fn();
    const { t } = make({ onFill, log });
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    sockets[0]!.receive({ channel: 'userFills', data: { user: '0xa', fills: [rawFill, rawFill] } });
    expect(onFill).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalled();
  });

  it('un événement tardif d’une ancienne socket n’affecte pas la nouvelle connexion', async () => {
    const { t } = make();
    t.setAddresses(['0xa']);
    t.start();
    const old = sockets[0]!;
    old.open();
    t.stop();
    t.start();
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    old.onclose?.({});
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
    expect(t.isConnected()).toBe(true);
    t.start();
    expect(sockets).toHaveLength(2);
    t.stop();
  });

  it('se reconnecte même si createSocket lève une fois', async () => {
    let calls = 0;
    const made: FakeSocket[] = [];
    const onConnected = vi.fn();
    const t = new WsTracker({
      createSocket: () => { if (calls++ === 0) throw new Error('nope'); const s = new FakeSocket(); made.push(s); return s; },
      onFill: vi.fn(), onConnected, log: () => {},
    });
    t.setAddresses(['0xa']);
    t.start();
    expect(made).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(made).toHaveLength(1);
    made[0]!.open();
    expect(onConnected).toHaveBeenCalledTimes(1);
    t.stop();
  });

  it('ferme et se reconnecte après plus de 60 s de silence, puis se réabonne', async () => {
    const { t, onConnected } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets[0]!.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]!.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(sockets[1]!.sent).toContainEqual({ method: 'subscribe', subscription: { type: 'userFills', user: '0xa' } });
    expect(onConnected).toHaveBeenCalledTimes(2);
    t.stop();
  });

  it('abandonne une connexion qui ne s’ouvre jamais et en relance une', async () => {
    const { t, onConnected } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.close = () => { sockets[0]!.readyState = 3; }; // réseau coupé : aucun onclose
    await vi.advanceTimersByTimeAsync(14_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1 + 1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(t.isConnected()).toBe(true);
    t.stop();
  });

  it('se reconnecte après un silence même si la fermeture ne confirme jamais', async () => {
    const { t, onConnected } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    sockets[0]!.close = () => { sockets[0]!.readyState = 2; }; // CLOSING sans fin, aucun onclose
    await vi.advanceTimersByTimeAsync(90_000 + 1000);
    expect(sockets).toHaveLength(2);
    sockets[0]!.onclose?.({}); // confirmation tardive de l’ancienne socket : ignorée
    sockets[1]!.open();
    expect(onConnected).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
    t.stop();
  });

  it('un message reçu repousse la détection de silence', async () => {
    const { t } = make();
    t.setAddresses(['0xa']);
    t.start();
    sockets[0]!.open();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      sockets[0]!.receive({ channel: 'pong' });
    }
    expect(sockets[0]!.readyState).toBe(1);
    t.stop();
  });
});
