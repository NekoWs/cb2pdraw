/**
 * Pure UI-shell helpers for the cb2pdraw workbench: seed parsing, status and
 * badge labels, gutter line counting, diagnostic level labels.
 *
 * Pure module — no DOM, no Node APIs (importable from Vitest), same contract
 * as compile.ts / format.ts / highlight.ts. The DOM wiring itself lives in
 * ../main.ts and stays a thin glue layer over these helpers.
 */

export const DEFAULT_SEED = 20240613;

/** Lifecycle state of the status badge. */
export type BuildStatus = 'standby' | 'pass' | 'fail';

export interface StatusInfo {
  key: BuildStatus;
  /** Fully localized (zh-CN) badge label. */
  label: string;
}

/**
 * Parse a seed field value. Accepts an optional sign followed by digits only
 * (no exponent/decimal form), trimmed, within the JS safe-integer range.
 * Anything else — '', 'abc', '1.5', '1e5', oversized literals — is invalid
 * and yields undefined so the popover can flag the field instead of silently
 * coercing.
 */
export function parseSeed(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Status badge label for the current compile. */
export function statusOf(source: string, errorCount: number, commandCount: number): StatusInfo {
  if (source.trim() === '') return { key: 'standby', label: '待机' };
  if (errorCount === 0 && commandCount === 0) return { key: 'standby', label: '未生成命令' };
  if (errorCount === 0) return { key: 'pass', label: `编译成功 · ${commandCount} 条命令` };
  return { key: 'fail', label: `编译失败 · ${errorCount} 个错误` };
}

/** Drawer badge labels (命令/错误/警告) — the only place these strings live. */
export function badgeLabels(
  commandCount: number,
  errorCount: number,
  warningCount: number,
): { commands: string; errors: string; warnings: string } {
  return {
    commands: `${commandCount} 条命令`,
    errors: `${errorCount} 个错误`,
    warnings: `${warningCount} 个警告`,
  };
}

/** Editor foot counters: 「N 行」/「N 条命令」. */
export function lineCountLabel(count: number): string {
  return `${count} 行`;
}

export function commandCountLabel(count: number): string {
  return `${count} 条命令`;
}

/**
 * Gutter row count for an editor buffer. An empty buffer still shows one row
 * so the gutter never collapses; a trailing newline counts as its own row
 * (matching how textareas/renderers display the final empty line).
 */
export function gutterCount(text: string): number {
  let count = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

/**
 * Chinese level label for a diagnostic severity. Core currently emits
 * 'warning' | 'info'; 'error' is mapped for forward compatibility.
 */
export function diagLabel(severity: string): string {
  if (severity === 'warning') return '警告';
  if (severity === 'error') return '错误';
  return '信息';
}
