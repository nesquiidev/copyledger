import { parseFill, type RawFill } from '@copyledger/core/hyperliquid';
import type { Fill } from '@copyledger/core/types';

export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface WsTrackerDeps {
  createSocket: (url: string) => WebSocketLike;
  onFill: (address: string, fill: Fill) => void;
  onConnected: (addresses: string[]) => void;
  log?: (m: string) => void;
  url?: string;
}

const OPEN = 1;
const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;

export class WsTracker {
  private ws: WebSocketLike | null = null;
  private wanted = new Set<string>();
  private subscribed = new Set<string>();
  private backoff = 1000;
  private stopped = false;
  private ping: ReturnType<typeof setInterval> | null = null;
  private lastMessage = 0;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly log: (m: string) => void;

  constructor(private readonly deps: WsTrackerDeps) {
    this.log = deps.log ?? console.log;
  }

  start(): void {
    if (this.ws || this.reconnect) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    this.clearPing();
    const ws = this.ws;
    this.ws = null;
    this.subscribed.clear();
    try {
      ws?.close();
    } catch (err) {
      this.log(`WebSocket: erreur à la fermeture (${String(err)})`);
    }
  }

  isConnected(): boolean {
    return this.ws?.readyState === OPEN;
  }

  setAddresses(list: string[]): void {
    const next = new Set(list.map((a) => a.toLowerCase()));
    if (this.isConnected()) {
      for (const a of this.subscribed) if (!next.has(a)) this.sub('unsubscribe', a);
      for (const a of next) if (!this.subscribed.has(a)) this.sub('subscribe', a);
    }
    this.wanted = next;
  }

  private sub(method: 'subscribe' | 'unsubscribe', user: string): void {
    this.ws?.send(JSON.stringify({ method, subscription: { type: 'userFills', user } }));
    if (method === 'subscribe') this.subscribed.add(user);
    else this.subscribed.delete(user);
  }

  private clearPing(): void {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  /**
   * Met de côté une socket morte et programme la reconnexion sans attendre son
   * onclose : réseau coupé ou Mac en veille, il peut n'arriver jamais.
   */
  private abandon(ws: WebSocketLike, reason: string): void {
    if (this.ws !== ws) return;
    this.log(`WebSocket ${reason}, abandon`);
    this.clearPing();
    this.subscribed.clear();
    this.ws = null;
    try {
      ws.close();
    } catch (err) {
      this.log(`WebSocket: erreur à la fermeture (${String(err)})`);
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.log(`WebSocket fermé, reconnexion dans ${this.backoff} ms`);
    this.reconnect = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private connect(): void {
    this.reconnect = null;
    let ws: WebSocketLike;
    try {
      ws = this.deps.createSocket(this.deps.url ?? 'wss://api.hyperliquid.xyz/ws');
    } catch (err) {
      this.log(`WebSocket: création impossible (${String(err)})`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.lastMessage = Date.now();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (ws.readyState !== OPEN) this.abandon(ws, 'connexion trop longue');
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.backoff = 1000;
      this.lastMessage = Date.now();
      this.subscribed.clear();
      for (const a of this.wanted) this.sub('subscribe', a);
      this.clearPing();
      this.ping = setInterval(() => {
        if (this.ws !== ws) return;
        if (Date.now() - this.lastMessage > 2 * PING_MS) {
          this.abandon(ws, 'silencieux');
          return;
        }
        try {
          ws.send(JSON.stringify({ method: 'ping' }));
        } catch (err) {
          this.log(`WebSocket: ping impossible (${String(err)})`);
        }
      }, PING_MS);
      this.log(`WebSocket connecté, ${this.wanted.size} wallets`);
      this.deps.onConnected([...this.wanted]);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessage = Date.now();
      this.handle(String(ev.data));
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearPing();
      this.subscribed.clear();
      this.ws = null;
      this.scheduleReconnect();
    };
  }

  private handle(text: string): void {
    let msg: { channel?: string; data?: { isSnapshot?: boolean; user?: string; fills?: RawFill[] } };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.channel !== 'userFills' || !msg.data || msg.data.isSnapshot) return;
    const user = msg.data.user?.toLowerCase();
    if (!user) return;
    for (const raw of msg.data.fills ?? []) {
      try {
        this.deps.onFill(user, parseFill(raw));
      } catch (err) {
        this.log(`WebSocket: fill ignoré (${String(err)})`);
      }
    }
  }
}
