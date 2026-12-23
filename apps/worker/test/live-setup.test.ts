import { describe, expect, it, vi } from 'vitest';
import { copySchema } from '@copyledger/core/config';
import type { ExchangeLike } from '../src/live-broker';
import { accountEnabled, createLiveDeps } from '../src/live-setup';

const KEY = `0x${'ab'.repeat(32)}`;
const ADDRESS = `0x${'12'.repeat(20)}`;
const SKIPPED = 'compte réel : HL_ACCOUNT_ADDRESS / HL_AGENT_PRIVATE_KEY absents ou invalides, compte désactivé';

const account = (live?: object) =>
  copySchema.parse({ extraAccounts: [{ id: 'reel', label: 'réel', startingCapital: 100, ...(live ? { live } : {}) }] }).extraAccounts[0]!;

function deps(env: Record<string, string | undefined>, makeExchange = vi.fn((_k: `0x${string}`): ExchangeLike => ({
  order: vi.fn(async () => ({})), updateLeverage: vi.fn(async () => ({})),
}))) {
  const log = vi.fn((_m: string) => {});
  const fetchState = vi.fn(async () => ({ positions: [], accountValue: 100 }));
  return { env, log, fetchState, makeExchange };
}
const logged = (d: ReturnType<typeof deps>) => d.log.mock.calls.map((c) => c[0]);

describe('createLiveDeps', () => {
  it('sans live : démo simulée (undefined), rien de construit', () => {
    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY });
    expect(createLiveDeps(account(), d)).toBeUndefined();
    expect(d.makeExchange).not.toHaveBeenCalled();
    expect(accountEnabled(account())).toBe(true);
  });

  it('mode off : compte non créé, rien de construit', () => {
    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY });
    expect(createLiveDeps(account({ mode: 'off' }), d)).toBeNull();
    expect(d.makeExchange).not.toHaveBeenCalled();
    expect(accountEnabled(account({ mode: 'off' }))).toBe(false);
    expect(accountEnabled(account({ mode: 'blanc' }))).toBe(true);
  });

  it.each([
    ['clé absente', { HL_ACCOUNT_ADDRESS: ADDRESS }],
    ['adresse absente', { HL_AGENT_PRIVATE_KEY: KEY }],
    ['clé trop courte', { HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY.slice(0, 60) }],
    ['adresse invalide', { HL_ACCOUNT_ADDRESS: '0x12', HL_AGENT_PRIVATE_KEY: KEY }],
    ['clé sans 0x', { HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: 'ab'.repeat(32) }],
  ])('%s : compte ignoré avec la ligne exacte, la clé n’apparaît dans aucun log', (_n, env) => {
    for (const mode of ['blanc', 'reel']) {
      const d = deps(env);
      expect(createLiveDeps(account({ mode }), d)).toBeNull();
      expect(logged(d)).toEqual([SKIPPED]);
      expect(d.makeExchange).not.toHaveBeenCalled();
      expect(logged(d).some((m) => m.includes('ab'.repeat(8)))).toBe(false);
    }
  });

  it('clé refusée par le portefeuille : compte ignoré, le message d’erreur (qui la contient) n’est pas affiché', () => {
    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY }, vi.fn((k: `0x${string}`): ExchangeLike => {
      throw new Error(`clé invalide ${k}`);
    }));
    expect(createLiveDeps(account({ mode: 'reel' }), d)).toBeNull();
    expect(logged(d)).toEqual([SKIPPED]);
    expect(logged(d).some((m) => m.includes(KEY))).toBe(false);
  });

  it('à blanc : aucun client d’échange ni portefeuille construit, l’échange factice refuse tout', async () => {
    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY });
    const live = createLiveDeps(account({ mode: 'blanc' }), d)!;
    expect(live).toMatchObject({ mode: 'blanc', maxOrderUsd: 25, maxSlippage: 0.01 });
    expect(d.makeExchange).not.toHaveBeenCalled();
    const r = await live.broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, { szDecimals: 5, maxLeverage: 40, asset: 0 }, 0.01);
    expect(r.ok).toBe(false);
    expect(logged(d).some((m) => m.includes(KEY))).toBe(false);
  });

  it('réel : client construit avec la clé, synchro sur l’adresse du compte principal', async () => {
    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY });
    const live = createLiveDeps(account({ mode: 'reel', maxOrderUsd: 30 }), d)!;
    expect(live).toMatchObject({ mode: 'reel', maxOrderUsd: 30 });
    expect(d.makeExchange).toHaveBeenCalledWith(KEY);
    await live.broker.sync();
    expect(d.fetchState).toHaveBeenCalledWith(ADDRESS);
    expect(logged(d).some((m) => m.includes(KEY) || m.includes('ab'.repeat(8)))).toBe(false);
  });

  it('réseau de test : clé HL_TESTNET_AGENT_PRIVATE_KEY, la clé du vrai réseau ne sert pas', async () => {
    const onlyMain = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_AGENT_PRIVATE_KEY: KEY });
    expect(createLiveDeps(account({ mode: 'reel', network: 'testnet' }), onlyMain)).toBeNull();
    expect(logged(onlyMain)).toContain('compte réel : HL_ACCOUNT_ADDRESS / HL_TESTNET_AGENT_PRIVATE_KEY absents ou invalides, compte désactivé');
    expect(onlyMain.makeExchange).not.toHaveBeenCalled();

    const d = deps({ HL_ACCOUNT_ADDRESS: ADDRESS, HL_TESTNET_AGENT_PRIVATE_KEY: KEY });
    const live = createLiveDeps(account({ mode: 'reel', network: 'testnet' }), d)!;
    expect(live).toMatchObject({ mode: 'reel' });
    expect(d.makeExchange).toHaveBeenCalledWith(KEY);
    expect(logged(d)).toContain('compte réel : compte réel sur le réseau de test en mode réel (ordres envoyés)');
  });

  it('réseau par défaut : le vrai (mainnet)', () => {
    expect(account({ mode: 'blanc' }).live?.network).toBe('mainnet');
  });
});
