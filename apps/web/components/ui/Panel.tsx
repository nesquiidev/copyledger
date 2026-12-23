import type { ReactNode } from 'react';

/** Cadre de page façon terminal : bordure fine, en-tête facultatif (titre à gauche, contenu libre à droite). */
export function Panel({ title, right, children, className = '' }: {
  title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section className={`overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 text-[12.5px] text-zinc-200 ${className}`}>
      {(title || right) && (
        <header className="flex items-center gap-4 border-b border-zinc-800 px-4 py-2.5">
          {title && <h2 className="text-sm font-semibold text-zinc-50">{title}</h2>}
          {right && <span className="ml-auto flex items-center gap-3">{right}</span>}
        </header>
      )}
      {children}
    </section>
  );
}
