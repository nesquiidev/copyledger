import type { Position } from '@copyledger/core/types';

/** Une simple variation de prix (valeur, latent) n'est réécrite en base qu'à ce rythme. */
const REFRESH_MS = 30_000;

/**
 * Écriture des positions suivies : tout de suite quand une position change vraiment, au plus toutes les 30 s sinon. Chaque
 * relevé (toutes les 6 s par wallet) réécrivait toutes les lignes, soit l'essentiel des 20 Go écrits par jour.
 */
export function createPositionWriter(write: (address: string, positions: Position[], now: number) => void) {
  const last = new Map<string, { at: number; key: string }>();
  return (address: string, positions: Position[], now: number): void => {
    const key = JSON.stringify(positions.map((p) => [p.coin, p.szi, p.entryPx, p.leverage]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
    const prev = last.get(address);
    if (prev && prev.key === key && now - prev.at < REFRESH_MS) return;
    write(address, positions, now);
    last.set(address, { at: now, key });
  };
}
