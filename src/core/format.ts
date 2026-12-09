/**
 * Number / identifier formatting helpers (spec §9).
 */

/** Shortest round-trip representation; normalizes -0 to 0. */
export function formatNumber(n: number): string {
  if (n === 0) return '0';
  return String(n);
}

/** Format a number for use inside generated formulas. Keeps integers clean. */
export function fmt(n: number): string {
  return formatNumber(n);
}

/** Sanitize an arbitrary string into a valid pdraw identifier fragment. */
export function identSafe(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(safe) ? safe : `_${safe}`;
}

/** Clamp helper. */
export function clampInt(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.floor(v)));
}