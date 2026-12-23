import type { ExtraAccount } from '@copyledger/core/config';
import type { CopyServiceDeps } from './copy';
import { LiveBroker, type ExchangeLike, type LiveBrokerDeps } from './live-broker';

export type LiveDeps = NonNullable<CopyServiceDeps['live']>;

export interface LiveSetupDeps {
  env: { HL_ACCOUNT_ADDRESS?: string; HL_AGENT_PRIVATE_KEY?: string; HL_TESTNET_AGENT_PRIVATE_KEY?: string };
  log: (m: string) => void;
  fetchState: LiveBrokerDeps['fetchState'];
  /** Client d'échange signé par la clé de l'API wallet (production : ExchangeClient + privateKeyToAccount). */
  makeExchange: (key: `0x${string}`) => ExchangeLike;
  /** Réseau de test : marchés et prix propres au réseau d'exécution (voir `LiveBrokerDeps.venue`). */
  venue?: LiveBrokerDeps['venue'];
}

/** Un compte réel en mode off n'est pas créé du tout (ni service, ni base). */
export function accountEnabled(a: ExtraAccount): boolean {
  return a.live?.mode !== 'off';
}

/** En mode à blanc, rien ne doit partir : tout envoi est refusé avant même d'atteindre le réseau. */
const blankExchange: ExchangeLike = {
  order: async () => { throw new Error('mode à blanc : aucun ordre envoyé'); },
  updateLeverage: async () => { throw new Error('mode à blanc : aucun ordre envoyé'); },
};

/**
 * Compte réel : `undefined` pour une démo simulée, `null` si le compte ne doit pas être créé (mode off, ou
 * variables d'environnement absentes ou invalides). La clé privée ne quitte pas cette fonction et n'est
 * jamais journalisée, ni elle ni un message d'erreur qui pourrait la reprendre.
 */
export function createLiveDeps(a: ExtraAccount, d: LiveSetupDeps): LiveDeps | null | undefined {
  if (!a.live) return undefined;
  if (a.live.mode === 'off') return null;
  const testnet = a.live.network === 'testnet';
  // Une API wallet n'existe que sur le réseau où elle a été créée : le testnet a sa propre clé.
  const keyName = testnet ? 'HL_TESTNET_AGENT_PRIVATE_KEY' : 'HL_AGENT_PRIVATE_KEY';
  const skipped = () => {
    d.log(`compte ${a.label} : HL_ACCOUNT_ADDRESS / ${keyName} absents ou invalides, compte désactivé`);
    return null;
  };
  const address = d.env.HL_ACCOUNT_ADDRESS ?? '';
  const key = d.env[keyName] ?? '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !/^0x[0-9a-fA-F]{64}$/.test(key)) return skipped();
  // API wallet approuvée par le compte principal : elle signe au nom de ce compte, sans adresse à passer
  // (surtout pas `vaultAddress`, réservé aux vaults et sous-comptes). L'adresse ne sert qu'à la synchro.
  let exchange = blankExchange;
  if (a.live.mode === 'reel') {
    try {
      exchange = d.makeExchange(key as `0x${string}`);
    } catch {
      return skipped(); // le message d'erreur pourrait reprendre la clé : on ne l'affiche pas
    }
  }
  const broker = new LiveBroker({ address, exchange, fetchState: d.fetchState, ...(d.venue ? { venue: d.venue } : {}) });
  const where = testnet ? ' sur le réseau de test' : '';
  d.log(`compte ${a.label} : compte réel${where} en mode ${a.live.mode === 'reel' ? 'réel (ordres envoyés)' : 'à blanc (aucun ordre envoyé)'}`);
  return { mode: a.live.mode, broker, maxOrderUsd: a.live.maxOrderUsd, maxSlippage: a.live.maxSlippage };
}
