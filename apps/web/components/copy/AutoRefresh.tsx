'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/** Re-rend la page toutes les 5 s et affiche l'âge de la dernière photo du compte. */
export function AutoRefresh({ updatedAt }: { updatedAt: number | null }) {
  const router = useRouter();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const refresh = setInterval(() => router.refresh(), 5000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(refresh); clearInterval(clock); };
  }, [router]);
  const age = updatedAt === null || now === null ? null : Math.max(0, Math.round((now - updatedAt) / 1000));
  const stale = updatedAt === null || (age !== null && age > 60);
  return (
    <span className="flex items-center gap-2 text-xs text-zinc-400" suppressHydrationWarning>
      <span className={`h-2 w-2 rounded-full ${stale ? 'bg-amber-400' : 'bg-emerald-400 shadow-[0_0_0_3px_rgba(52,211,153,0.18)]'}`} />
      {updatedAt === null ? 'en attente du worker' : age === null ? 'en direct' : stale ? `dernière mise à jour il y a ${age} s` : `en direct · mis à jour il y a ${age} s`}
    </span>
  );
}
