'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { WORKER_URL } from '@/lib/config';

export function AddWallet() {
  const router = useRouter();
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  return (
    <form
      className="flex items-center gap-2 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        const address = value.trim().toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(address)) return setError('adresse invalide');
        const res = await fetch(`${WORKER_URL}/wallets/${address}/pin`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }),
        }).catch(() => null);
        if (!res) return setError('worker injoignable');
        if (!res.ok) return setError(`refusé : HTTP ${res.status}`);
        setValue('');
        setError('');
        router.refresh();
      }}
    >
      <input className="w-96 rounded bg-zinc-900 px-2 py-1" placeholder="0x… adresse à suivre" value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="rounded bg-emerald-700 px-3 py-1 hover:bg-emerald-600">Suivre</button>
      {error && <span className="text-red-400">{error}</span>}
    </form>
  );
}
