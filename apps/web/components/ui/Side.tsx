/** Couleur du texte pour un sens : LONG/achat ou SHORT/vente ; le vert et le rouge restent aux gains et aux pertes. */
export const sideText = (side: 'LONG' | 'SHORT' | null | undefined) =>
  side === 'LONG' ? 'text-long' : side === 'SHORT' ? 'text-short' : '';

export function SideBadge({ szi }: { szi: number }) {
  return szi > 0
    ? <span className="ml-2 rounded bg-long/15 px-1.5 py-px text-[10px] font-semibold text-long">LONG</span>
    : <span className="ml-2 rounded bg-short/10 px-1.5 py-px text-[10px] font-semibold text-short">SHORT</span>;
}
