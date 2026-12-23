const oneDecimal = (x: number) => (Math.round(x * 10) / 10).toString().replace('.', ',');

export function formatUsd(n: number): string {
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  if (a >= 1e6) return `${sign}${oneDecimal(a / 1e6)} M$`;
  if (a >= 1e3) return `${sign}${oneDecimal(a / 1e3)} k$`;
  return `${sign}${Math.round(a)} $`;
}

export function formatSignedUsd(n: number): string {
  return n >= 0 ? `+${formatUsd(n)}` : formatUsd(n);
}

export function formatPx(n: number): string {
  return String(Number(n.toPrecision(6)));
}

/** Prix affiché dans le dashboard : comme formatPx, avec la virgule française. */
export function formatPrice(n: number): string {
  return formatPx(n).replace('.', ',');
}

export function shortAddr(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function pct(x: number): string {
  return `${Math.round(x * 100)} %`;
}

export function signedPct(x: number): string {
  const v = Math.round(x * 100);
  return `${v >= 0 ? '+' : ''}${v} %`;
}

export function dec1(x: number): string {
  return x.toFixed(1).replace('.', ',');
}

/** Deux décimales, virgule française (scores, corrélations). */
export function dec2(x: number): string {
  return x.toFixed(2).replace('.', ',');
}

const MONEY = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Montant exact en dollars : « 10 312,48 $ ». */
export function formatMoney(n: number): string {
  return `${MONEY.format(n)} $`;
}

export function formatSignedMoney(n: number): string {
  return n >= 0 ? `+${formatMoney(n)}` : formatMoney(n);
}
