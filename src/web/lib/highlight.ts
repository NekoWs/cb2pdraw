/**
 * Read-only syntax highlighting for the output panel.
 *
 * The tokenizer is pure and lossless: `highlightLine(line).map(s => s.text).join('')`
 * always reproduces `line` exactly, so copying from the highlighted view can
 * never corrupt the underlying text. Rendering assigns `textContent` per
 * segment (never innerHTML with generated markup), keeping it XSS-safe.
 *
 * Pure module — no DOM, no Node APIs (importable from Vitest).
 */

export type HlClass = 'kw' | 'ns' | 'num' | 'comment' | 'txt';

export interface HlSegment {
  text: string;
  cls: HlClass;
}

/** pdraw grammar keywords highlighted in the output. */
const KEYWORDS = new Set([
  'pdraw',
  'particle',
  'compose',
  'emitter',
  'draw',
  'where',
  'init',
  'tick',
  'look',
  'let',
  'spawn',
  'filter',
  'kill',
  'move',
  'rate',
  'burst',
  'life',
  'render',
  'samples',
]);

/** Dotted runtime namespaces in generated formulas. */
const NS_RE = /\b(?:sample|time|particle|initial|pos|velocity|color)\.[\w.]*/;
/** Integer / decimal / scientific numbers. */
const NUM_RE = /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/;
/** Bare identifiers (keyword candidates). */
const WORD_RE = /\b[A-Za-z_]\w*\b/;

const TOKEN_RE = new RegExp(
  `(${NS_RE.source})|(${NUM_RE.source})|(${WORD_RE.source})`,
  'g',
);

/**
 * Tokenize one output line into lossless highlight segments.
 * Whole-line `#` comments become a single `comment` segment. An inline `#`
 * comment (hash followed by whitespace or end-of-line) also becomes a trailing
 * `comment` segment; `#rrggbb` color literals are not comments.
 */
export function highlightLine(line: string): HlSegment[] {
  if (isComment(line)) return [{ text: line, cls: 'comment' }];
  const commentAt = inlineCommentIndex(line);
  const segments = tokenize(commentAt === -1 ? line : line.slice(0, commentAt));
  if (commentAt !== -1) {
    segments.push({ text: line.slice(commentAt), cls: 'comment' });
  }
  return segments;
}

/** Index of the first inline comment hash, or -1 when the line has none. */
function inlineCommentIndex(line: string): number {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '#' && (i + 1 >= line.length || /\s/.test(line[i + 1] as string))) {
      return i;
    }
  }
  return -1;
}

function tokenize(line: string): HlSegment[] {
  const segments: HlSegment[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    const token = match[0];
    if (match.index > last) {
      segments.push({ text: line.slice(last, match.index), cls: 'txt' });
    }
    let cls: HlClass = 'txt';
    if (match[1] !== undefined) {
      cls = 'ns';
    } else if (match[2] !== undefined) {
      cls = 'num';
    } else if (KEYWORDS.has(token)) {
      cls = 'kw';
    }
    segments.push({ text: token, cls });
    last = match.index + token.length;
  }

  if (last < line.length) {
    segments.push({ text: line.slice(last), cls: 'txt' });
  }
  return segments;
}

/** Tokenize a whole multi-line output (one segment array per line). */
export function highlightLines(text: string): HlSegment[][] {
  return text.split('\n').map(highlightLine);
}

function isComment(line: string): boolean {
  return /^\s*#/.test(line);
}
