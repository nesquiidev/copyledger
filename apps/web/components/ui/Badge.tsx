import type { ReactNode } from 'react';

const TONES = {
  green: 'bg-emerald-400/10 text-emerald-400',
  red: 'bg-red-400/10 text-red-400',
  amber: 'bg-amber-400/10 text-amber-400',
  sky: 'bg-sky-400/10 text-sky-400',
  fuchsia: 'bg-fuchsia-400/10 text-fuchsia-400',
  zinc: 'bg-zinc-800 text-zinc-300',
} as const;

export type BadgeTone = keyof typeof TONES;

export function Badge({ tone = 'zinc', children }: { tone?: BadgeTone; children: ReactNode }) {
  return <span className={`inline-block whitespace-nowrap rounded px-2 py-0.5 text-[11px] ${TONES[tone]}`}>{children}</span>;
}
