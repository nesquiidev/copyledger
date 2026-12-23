'use client';

import { useState } from 'react';
import { WORKER_URL } from '@/lib/config';

export function RescoreButton() {
  const [msg, setMsg] = useState('');
  return (
    <span className="flex items-center gap-2 text-sm">
      <button
        className="rounded bg-zinc-800 px-3 py-1 hover:bg-zinc-700"
        onClick={async () => {
          const res = await fetch(`${WORKER_URL}/discovery/run`, { method: 'POST' }).catch(() => null);
          setMsg(res?.ok ? 'recalcul lancé (30 à 60 min)' : 'worker injoignable');
        }}
      >
        Recalculer le classement
      </button>
      {msg && <span className="text-zinc-400">{msg}</span>}
    </span>
  );
}
