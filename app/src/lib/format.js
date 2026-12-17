const ONE = 10_000_000n;

/** 7-decimal integer → "12,345.67" (rounded down to `dp` places). */
export function amount(v, dp = 2) {
  if (v === null || v === undefined) return '—';
  const n = BigInt(v);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const whole = (a / ONE).toLocaleString('en-US');
  const frac = (a % ONE).toString().padStart(7, '0').slice(0, dp);
  return `${neg ? '−' : ''}${whole}${dp ? `.${frac}` : ''}`;
}

/** 7-decimal price → "$0.8500". */
export const price = (v, dp = 4) => (v === null || v === undefined ? '—' : `$${amount(v, dp)}`);

/** 7-decimal rate → "4.52%". */
export const pct = (v, dp = 2) => (v === null || v === undefined ? '—' : `${(Number(v) / 1e5).toFixed(dp)}%`);

/** "12.5" → 125000000n; null when it is not a positive amount with at most 7 decimals. */
export function parseAmount(s) {
  const m = /^\s*(\d{1,12})(?:\.(\d{0,7}))?\s*$/.exec(String(s ?? '').replace(/,/g, ''));
  if (!m) return null;
  const v = BigInt(m[1]) * ONE + BigInt((m[2] ?? '').padEnd(7, '0') || '0');
  return v > 0n ? v : null;
}

export const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');

export function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${(s / 3600).toFixed(1)} h ago`;
}
