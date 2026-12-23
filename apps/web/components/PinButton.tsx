'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { WORKER_URL } from '@/lib/config';

export function PinButton({ address, pinned }: { address: string; pinned: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <span>
    <button
      disabled={busy}
      className="rounded px-2 py-0.5 text-xs hover:bg-zinc-800 disabled:opacity-50"
      onClick={async () => {
        setBusy(true);
        const res = await fetch(`${WORKER_URL}/wallets/${address}/pin`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: !pinned }),
        }).catch(() => null);
        setBusy(false);
        if (!res) return setError('worker injoignable');
        if (!res.ok) return setError(`échec : HTTP ${res.status}`);
        setError('');
        router.refresh();
      }}
    >
      {pinned ? '📌 épinglé' : 'épingler'}
    </button>
    {error && <span className="ml-2 text-xs text-red-400">{error}</span>}
    </span>
  );
}
