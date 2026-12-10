/**
 * Output-format conversions for the web workbench.
 *
 * Mode A ("multi-line"): the transpiler output as-is — `#` header/comments and
 * trailing-`\` continuation lines intact (ParticleViewer-readable).
 * Mode B ("single-line"): every command flattened onto exactly one physical
 * line and all `#` comment lines stripped.
 *
 * Pure module — no DOM, no Node APIs (importable from Vitest).
 */

/** True for comment-only lines (leading `#` after optional whitespace). */
export function isCommentLine(line: string): boolean {
  return /^\s*#/.test(line);
}

/** Drop comment-only lines and blank lines; keep everything else verbatim. */
export function stripCommentLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !isCommentLine(line) && line.trim() !== '')
    .join('\n');
}

/**
 * Flatten transpiler output to Mode B: join trailing-`\` continuation lines into
 * single physical lines and strip `#` comment lines. Each surviving command
 * occupies exactly one line, in source order.
 *
 * Continuation markers are only meaningful on non-comment lines (the emitter
 * never splits a comment across continuations), so comment detection happens
 * while no continuation is pending.
 */
export function toSingleLine(text: string): string {
  const out: string[] = [];
  let pending: string | null = null;

  const flush = (): void => {
    if (pending !== null) {
      out.push(pending.replace(/^\/\s*/, '').trimEnd());
      pending = null;
    }
  };

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (pending === null) {
      // Drop blank and comment lines only between commands.
      if (line.trim() === '' || isCommentLine(line)) continue;
    }
    const add = (piece: string): void => {
      if (piece === '') return;
      pending = pending === null ? piece : `${pending} ${piece}`;
    };
    if (line.endsWith('\\')) {
      add(line.slice(0, -1).trim());
      continue;
    }
    add(line.trim());
    flush();
  }
  flush();
  return out.join('\n');
}
