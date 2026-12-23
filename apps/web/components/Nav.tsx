'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const LINKS = [
  { href: '/', label: 'Accueil', match: (p: string) => p === '/' },
  { href: '/flux', label: 'Flux', match: (p: string) => p.startsWith('/flux') },
  { href: '/wallets', label: 'Wallets', match: (p: string) => p.startsWith('/wallet') },
  { href: '/validation', label: 'Validation', match: (p: string) => p.startsWith('/validation') },
  { href: '/copie', label: 'Copie', match: (p: string) => p.startsWith('/copie') },
  { href: '/decision', label: 'Décision', match: (p: string) => p.startsWith('/decision') },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav className="flex items-center sm:gap-1 overflow-x-auto border-b border-zinc-800 bg-zinc-950 px-4 py-2 sm:px-6 text-sm">
      <span className="mr-4 hidden font-semibold sm:inline text-emerald-400">CopyLedger</span>
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href}
          className={`shrink-0 rounded px-1.5 py-1 sm:px-3 ${l.match(path) ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200'}`}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
