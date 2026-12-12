/**
 * Line splitting, command lexing and per-family brigadier-chain parsing
 * (spec §1). Both ACB (`/particleex`) and ExParticle (`/particlex`,
 * hyphenated subcommands) normalize into one IR.
 *
 * Pure TypeScript, no I/O. Parse failures never throw out of this module:
 * they degrade into `UnsupportedUnit`s with W-ARGPARSE diagnostics.
 */

import { DIAG, type Diagnostic } from './diagnostics.js';

// ---------------------------------------------------------------------------
// IR types (spec §4)
// ---------------------------------------------------------------------------

export type Family =
  | 'normal'
  | 'conditional'
  | 'parameter'
  | 'polarparameter'
  | 'tickparameter'
  | 'tickpolarparameter'
  | 'rgbaparameter'
  | 'rgbapolarparameter'
  | 'rgbatickparameter'
  | 'rgbatickpolarparameter';

export const SUPPORTED_FAMILIES: ReadonlySet<string> = new Set<Family>([
  'normal', 'conditional',
  'parameter', 'polarparameter', 'tickparameter', 'tickpolarparameter',
  'rgbaparameter', 'rgbapolarparameter', 'rgbatickparameter', 'rgbatickpolarparameter',
]);

/** Families that exist in the MOD but are intentionally unsupported. */
export const KNOWN_UNSUPPORTED_FAMILIES: ReadonlySet<string> = new Set([
  'image', 'imagematrix', 'video', 'videomatrix', 'text',
  'custom', 'custommatrix', 'customblock',
  'globalvariable', 'userfunction', 'functions', 'functionlist',
  'groupclear', 'groupremove', 'groupchange',
  'clearparticle', 'clearcache', 'cleargroup',
]);

export interface SpawnCommon {
  particle: string;
  /** Raw position tokens (may include `~` / `^` local coords), verbatim. */
  posTokens: [string, string, string];
  family: Family;
  /** Optional header color4 [r,g,b,a]. */
  color?: [number, number, number, number];
  /** Optional constant velocity3 (seed velocity when no speed expression). */
  speed?: [number, number, number];
  /** Parameter-region range (half extents for conditional, gaussian std for normal). */
  range?: [number, number, number];
  /** Sample count for normal (default 1). */
  count?: number;
  /** Particle age in ticks; -1 = immortal, 0 = vanilla default. */
  age?: number;
  /** Position/motion expression source text, undefined when "null" sentinel. */
  expression?: string;
  /** Motion time-step when a speed expression runs (default 1.0). */
  speedStep?: number;
  /** Original particle group string, with the null sentinel removed. */
  group?: string;
  /** Original command body (without leading '/'), kept for skip/degrade comments. */
  text?: string;
}

export interface NormalUnit extends SpawnCommon {
  kind: 'normal';
  range: [number, number, number];
  count: number;
}

export interface ConditionalUnit extends SpawnCommon {
  kind: 'conditional';
  range: [number, number, number];
  /** Grid step (default 0.1). */
  step: number;
  /** Predicate expression source text (required). */
  predicate: string;
}

export interface ParameterUnit extends SpawnCommon {
  kind: 'parameter';
  begin: number;
  end: number;
  step: number;
  /** Positional sample expression (the `<expression>` argument) source text;
   *  undefined when the "null" sentinel was given. Distinct from `expression`
   *  (the speedExpression). Parsed on the static codegen path (spec §7.2). */
  paramExpr?: string;
  /** True for the tick* (stream) variants: emit stream rate=cpt max=N. */
  tick: boolean;
  /** In-stream emit rate for tick variants (default 10). */
  cpt: number;
}

export type Unit = NormalUnit | ConditionalUnit | ParameterUnit;

export interface CommentUnit {
  kind: 'comment';
  text: string;
}

export interface PassthroughUnit {
  kind: 'passthrough';
  text: string;
}

export interface GroupRemoveUnit {
  kind: 'groupRemove';
  group: string;
  text: string;
}

export interface UnsupportedUnit {
  kind: 'unsupported';
  /** Original raw command text (without leading '/'). */
  text: string;
  reason: string;
  code: string;
  severity: 'warning' | 'info';
  /** Optional closest-manual-/pdraw hint. */
  hint?: string;
}

export type ParsedUnit = Unit | CommentUnit | PassthroughUnit | GroupRemoveUnit | UnsupportedUnit;

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

export interface ArgToken {
  text: string;
  quoted: boolean;
}

/**
 * Split a command argument string on whitespace, honoring `"..."` and
 * `'...'` groups. Double quotes support `\"` `\\` `\n` `\t` escapes; single
 * quotes are literal (MOD expression arguments are conventionally wrapped in
 * single quotes — `;` statement sequences and tuple assignments).
 */
export function lexArgs(src: string): ArgToken[] {
  const tokens: ArgToken[] = [];
  const unquoted = /[^\s"']+/y;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i++;
      const end = src.indexOf(quote, i);
      if (end === -1) throw new SyntaxError(`unterminated ${quote} string`);
      const literal = src.slice(i, end);
      if (quote === '\'' || !literal.includes('\\')) {
        tokens.push({ text: literal, quoted: true });
        i = end + 1;
        continue;
      }
      let start = i;
      let text = '';
      while (i < src.length && src[i] !== quote) {
        if (quote === '"' && src[i] === '\\' && i + 1 < src.length) {
          const nxt = src[i + 1]!;
          text += src.slice(start, i) + (nxt === 'n' ? '\n' : nxt === 't' ? '\t' : nxt);
          i += 2;
          start = i;
        } else {
          i++;
        }
      }
      if (i === src.length) throw new SyntaxError(`unterminated ${quote} string`);
      text += src.slice(start, i);
      i++; // closing quote
      tokens.push({ text, quoted: true });
      continue;
    }
    unquoted.lastIndex = i;
    const text = unquoted.exec(src)![0];
    i = unquoted.lastIndex;
    tokens.push({ text, quoted: false });
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Line classification
// ---------------------------------------------------------------------------

const PDRAW_RE = /^\/?\s*(?:pdraw|execute)(?:\s|$)/;

/**
 * Classify one input line. Never throws; unknown garbage returns a
 * comment-style unsupported unit so output remains valid.
 */
export function parseInputLine(raw: string, lineNo: number, diags: Diagnostic[]): ParsedUnit | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('#')) {
    return { kind: 'comment', text: trimmed };
  }
  // `\` continuation lines are not part of the MOD grammar we support.
  if (trimmed.endsWith('\\')) {
    diags.push({ line: lineNo, code: DIAG.CONT, severity: 'warning', message: 'line ends with "\\" continuation; handled as a whole line (continuations are not supported)' });
  }
  if (PDRAW_RE.test(trimmed)) {
    diags.push({ line: lineNo, code: DIAG.PASSTHROUGH, severity: 'info', message: 'pdraw/execute line passed through verbatim' });
    return { kind: 'passthrough', text: trimmed }; // verbatim, no re-prefixing (spec §5)
  }
  return parseCommand(trimmed, lineNo, diags);
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

function stripRoot(s: string): string {
  return s.replace(/^\/\s*/, '');
}

class ArgCursor {
  readonly toks: ArgToken[];
  idx = 0;
  constructor(toks: ArgToken[]) {
    this.toks = toks;
  }
  peek(): ArgToken | undefined {
    return this.toks[this.idx];
  }
  next(): ArgToken | undefined {
    return this.toks[this.idx++];
  }
  rest(): ArgToken[] {
    return this.toks.slice(this.idx);
  }
  done(): boolean {
    return this.idx >= this.toks.length;
  }
}

const DECIMAL = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;

function numberToken(tok: ArgToken): number {
  return !tok.quoted && DECIMAL.test(tok.text) ? Number(tok.text) : NaN;
}

interface Ctx {
  line: number;
  diags: Diagnostic[];
}

function argErr(ctx: Ctx, msg: string): UnsupportedUnit {
  return {
    kind: 'unsupported',
    text: '',
    reason: msg,
    code: DIAG.ARGPARSE,
    severity: 'warning',
  };
}

function readNumber(cur: ArgCursor, name: string, ctx: Ctx): number | UnsupportedUnit {
  const tok = cur.next();
  if (!tok) return argErr(ctx, `missing argument <${name}>`);
  const v = numberToken(tok);
  if (!Number.isFinite(v)) return argErr(ctx, `argument <${name}> '${tok.text}' is not a number`);
  return v;
}

function readInteger(cur: ArgCursor, name: string, ctx: Ctx): number | UnsupportedUnit {
  const v = readNumber(cur, name, ctx);
  return typeof v === 'number' && !Number.isInteger(v)
    ? argErr(ctx, `argument <${name}> must be an integer`)
    : v;
}

function readVec3(cur: ArgCursor, name: string, ctx: Ctx): [number, number, number] | UnsupportedUnit {
  const parts: number[] = [];
  for (let i = 0; i < 3; i++) {
    const tok = cur.next();
    if (!tok) return argErr(ctx, `missing component ${i + 1} of <${name}>`);
    const v = numberToken(tok);
    if (!Number.isFinite(v)) return argErr(ctx, `component ${i + 1} of <${name}> '${tok.text}' is not a number`);
    parts.push(v);
  }
  return parts as [number, number, number];
}

function readColor4(cur: ArgCursor, ctx: Ctx): [number, number, number, number] | UnsupportedUnit {
  const parts: number[] = [];
  for (let i = 0; i < 4; i++) {
    const tok = cur.next();
    if (!tok) return argErr(ctx, `missing component ${i + 1} of <color4>`);
    const v = numberToken(tok);
    if (!Number.isFinite(v)) return argErr(ctx, `component ${i + 1} of <color4> '${tok.text}' is not a number`);
    parts.push(v);
  }
  return parts as [number, number, number, number];
}

// Minecraft positions include bare ~ and ^, but require decimal offsets.
const COORD_RE = /^(?:[~^]?-?(?:\d+(?:\.\d*)?|\.\d+)|[~^])$/;

function readPos3(cur: ArgCursor, ctx: Ctx): [string, string, string] | UnsupportedUnit {
  const parts: string[] = [];
  for (let i = 0; i < 3; i++) {
    const tok = cur.next();
    if (!tok) return argErr(ctx, `missing component ${i + 1} of <pos3>`);
    if (tok.quoted || !COORD_RE.test(tok.text) || !Number.isFinite(Number(tok.text.replace(/^[~^]/, '')))) {
      return argErr(ctx, `component ${i + 1} of <pos3> ('${tok.text}') is not a valid coordinate`);
    }
    parts.push(tok.text);
  }
  if (parts.some((p) => p.startsWith('^')) && parts.some((p) => !p.startsWith('^'))) {
    return argErr(ctx, 'local coordinates (^) must be used for all three position components');
  }
  return parts as [string, string, string];
}

/** Treat top-level commas inside an unquoted token as separators? No: MOD
 *  expressions are single tokens; commas inside are part of the expression. */
function readString(cur: ArgCursor, name: string, ctx: Ctx): string | UnsupportedUnit {
  const tok = cur.next();
  if (!tok) return argErr(ctx, `missing argument <${name}>`);
  return tok.text;
}

const NULL_SENTINEL = 'null';

function stripSentinel(s: string): string | undefined {
  return s === NULL_SENTINEL ? undefined : s;
}

/** Keep the original group string for codegen to map to target names. */
function readGroupOpt(cur: ArgCursor): string | undefined {
  const token = cur.next();
  return token && stripSentinel(token.text);
}

function parseCommand(raw: string, lineNo: number, diags: Diagnostic[]): ParsedUnit {
  const ctx: Ctx = { line: lineNo, diags };
  const body = stripRoot(raw);
  const m = /^([A-Za-z][A-Za-z0-9_-]*)\s+([\s\S]*)$/.exec(body);
  if (!m) {
    diags.push({ line: lineNo, code: DIAG.ARGPARSE, severity: 'warning', message: 'unrecognized command shape' });
    return { kind: 'unsupported', text: body, reason: 'unrecognized command shape', code: DIAG.ARGPARSE, severity: 'warning' };
  }
  const root = m[1]!.toLowerCase();
  if (root !== 'particleex' && root !== 'particlex') {
    diags.push({ line: lineNo, code: DIAG.UNSUPPORTED_FAMILY, severity: 'warning', message: `unknown root command '${root}'` });
    return { kind: 'unsupported', text: body, reason: `unknown root command '${root}'`, code: DIAG.UNSUPPORTED_FAMILY, severity: 'warning', hint: 'only /particleex and /particlex are translated' };
  }
  const fm = /^([A-Za-z][A-Za-z0-9_-]*)\s*([\s\S]*)$/.exec(m[2]!);
  if (!fm) {
    diags.push({ line: lineNo, code: DIAG.ARGPARSE, severity: 'warning', message: 'missing subcommand' });
    return { kind: 'unsupported', text: body, reason: 'missing subcommand', code: DIAG.ARGPARSE, severity: 'warning' };
  }
  const familyRaw = fm[1]!;
  const family = familyRaw.replace(/-/g, '').toLowerCase();
  const rest = fm[2]!;
  if (SUPPORTED_FAMILIES.has(family) || family === 'group') {
    try {
      return buildUnit(family, new ArgCursor(lexArgs(rest)), ctx, body, lineNo, diags);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const unit = { ...argErr(ctx, error.message), text: body };
      diags.push({ line: lineNo, code: unit.code, severity: unit.severity, message: unit.reason });
      return unit;
    }
  }
  if (KNOWN_UNSUPPORTED_FAMILIES.has(family)) {
    diags.push({
      line: lineNo,
      code: DIAG.UNSUPPORTED_FAMILY,
      severity: 'warning',
      message: `family '${familyRaw}' has no /pdraw equivalent yet; kept as comment`,
    });
    return {
      kind: 'unsupported',
      text: body,
      reason: `unsupported family '${familyRaw}'`,
      code: DIAG.UNSUPPORTED_FAMILY,
      severity: 'warning',
      hint: 'see docs/pdraw-target-spec.md §8 for the manual /pdraw mapping',
    };
  }
  diags.push({ line: lineNo, code: DIAG.UNKNOWN_ID, severity: 'warning', message: `unknown subcommand '${familyRaw}'` });
  return { kind: 'unsupported', text: body, reason: `unknown subcommand '${familyRaw}'`, code: DIAG.UNKNOWN_ID, severity: 'warning' };
}

function tailDiagnostics(cur: ArgCursor, ctx: Ctx, body: string): Diagnostic | null {
  const leftover = cur.rest();
  if (leftover.length > 0) {
    return {
      line: ctx.line,
      code: DIAG.ARGTAIL,
      severity: 'warning',
      message: `ignored trailing arguments: ${leftover.map((t) => t.text).join(' ') || `(${leftover.length} token(s))`}`,
    };
  }
  return null;
}

function buildUnit(
  family: string,
  cur: ArgCursor,
  ctx: Ctx,
  body: string,
  lineNo: number,
  diags: Diagnostic[],
): ParsedUnit {
  let unit: ParsedUnit;
  switch (family) {
    case 'group':
      unit = parseGroupRemove(cur, ctx, body);
      break;
    case 'normal':
      unit = parseNormal(cur, ctx);
      break;
    case 'conditional':
      unit = parseConditional(cur, ctx);
      break;
    default:
      unit = parseParameterFamily(family, cur, ctx);
      break;
  }
  if (unit.kind === 'unsupported') {
    unit.text = body;
    diags.push({ line: lineNo, code: unit.code, severity: unit.severity, message: unit.reason });
    return unit;
  }
  unit.text = body; // parsed units keep the original body for skip/degrade comments
  const tail = tailDiagnostics(cur, ctx, body);
  if (tail) diags.push(tail);
  return unit;
}

function parseGroupRemove(cur: ArgCursor, ctx: Ctx, body: string): GroupRemoveUnit | UnsupportedUnit {
  const op = cur.next();
  if (!op) return argErr(ctx, 'missing group operation');
  const unsupported = (reason: string): UnsupportedUnit => ({
    kind: 'unsupported', text: body, reason, code: DIAG.GROUPMUT, severity: 'warning',
  });
  if (op.quoted || op.text !== 'remove') {
    return unsupported(`group operation '${op.text}' has no supported /pdraw mapping`);
  }
  const group = cur.next();
  if (!group) return argErr(ctx, 'missing argument <group>');
  const predicate = cur.next();
  if (predicate && stripSentinel(predicate.text) !== undefined) {
    return unsupported('group remove with a predicate has no supported /pdraw mapping');
  }
  if (!cur.done()) {
    const pos = readPos3(cur, ctx);
    if (!Array.isArray(pos)) return pos;
    if (!cur.done()) return argErr(ctx, 'unexpected arguments after group remove position');
  }
  return { kind: 'groupRemove', group: group.text, text: body };
}

function parseNormal(cur: ArgCursor, ctx: Ctx): ParsedUnit {
  const particleTok = cur.next();
  if (!particleTok) return argErr(ctx, 'missing <particle>');
  const pos = readPos3(cur, ctx);
  if (!Array.isArray(pos)) return pos;
  const color = readColor4(cur, ctx);
  if (!Array.isArray(color)) return color;
  const speed = readVec3(cur, 'speed', ctx);
  if (!Array.isArray(speed)) return speed;
  const range = readVec3(cur, 'range', ctx);
  if (!Array.isArray(range)) return range;
  let count = 1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const c = readInteger(cur, 'count', ctx);
    if (typeof c !== 'number') return c;
    count = c;
  }
  let age: number | undefined;
  if (!cur.done() && !cur.peek()!.quoted) {
    const a = readInteger(cur, 'age', ctx);
    if (typeof a !== 'number') return a;
    age = a;
  }
  let expression: string | undefined;
  if (!cur.done()) {
    const e = readString(cur, 'speedExpression', ctx);
    if (typeof e !== 'string') return e;
    expression = stripSentinel(e);
  }
  let speedStep = 1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const s = readNumber(cur, 'speedStep', ctx);
    if (typeof s !== 'number') return s;
    speedStep = s;
  }
  const group = readGroupOpt(cur);
  return {
    kind: 'normal',
    family: 'normal',
    particle: particleTok.text,
    posTokens: pos as [string, string, string],
    color: color as [number, number, number, number],
    speed: speed as [number, number, number],
    range: range as [number, number, number],
    count,
    age,
    expression,
    speedStep,
    group,
  };
}

function parseConditional(cur: ArgCursor, ctx: Ctx): ParsedUnit {
  const particleTok = cur.next();
  if (!particleTok) return argErr(ctx, 'missing <particle>');
  const pos = readPos3(cur, ctx);
  if (!Array.isArray(pos)) return pos;
  const color = readColor4(cur, ctx);
  if (!Array.isArray(color)) return color;
  const speed = readVec3(cur, 'speed', ctx);
  if (!Array.isArray(speed)) return speed;
  // Grid range tokens: `~`/`^` degrade with W-GRel (spec §7.3) instead of
  // failing numeric parsing; plain numbers behave exactly like readVec3.
  const rangeToks: string[] = [];
  for (let i = 0; i < 3; i++) {
    const tok = cur.next();
    if (!tok) return argErr(ctx, `missing component ${i + 1} of <range3>`);
    if (tok.quoted || !(COORD_RE.test(tok.text) || DECIMAL.test(tok.text))) {
      return argErr(ctx, `component ${i + 1} of <range3> ('${tok.text}') is not a valid coordinate`);
    }
    rangeToks.push(tok.text);
  }
  if (rangeToks.some((t) => t.startsWith('~') || t.startsWith('^'))) {
    return {
      kind: 'unsupported',
      text: '',
      reason: 'relative coordinates (~ or ^) in the conditional grid range cannot be enumerated',
      code: DIAG.GREl,
      severity: 'warning',
    };
  }
  const range = rangeToks.map((t) => Number(t)) as [number, number, number];
  if (range.some((r) => !Number.isFinite(r) || r < 0)) {
    return argErr(ctx, 'conditional grid extents must be finite and nonnegative');
  }
  const predicateTok = cur.next();
  if (!predicateTok) return argErr(ctx, 'missing <expression>');
  let step = 0.1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const s = readNumber(cur, 'step', ctx);
    if (typeof s !== 'number') return s;
    step = s;
  }
  let age: number | undefined;
  if (!cur.done() && !cur.peek()!.quoted) {
    const a = readInteger(cur, 'age', ctx);
    if (typeof a !== 'number') return a;
    age = a;
  }
  let expression: string | undefined;
  if (!cur.done()) {
    const e = readString(cur, 'speedExpression', ctx);
    if (typeof e !== 'string') return e;
    expression = stripSentinel(e);
  }
  let speedStep = 1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const s = readNumber(cur, 'speedStep', ctx);
    if (typeof s !== 'number') return s;
    speedStep = s;
  }
  const group = readGroupOpt(cur);
  return {
    kind: 'conditional',
    family: 'conditional',
    particle: particleTok.text,
    posTokens: pos as [string, string, string],
    color: color as [number, number, number, number],
    speed: speed as [number, number, number],
    range,
    step,
    predicate: predicateTok.text,
    age,
    expression,
    speedStep,
    group,
  };
}

type ParameterHeader = 'colorSpeed' | 'speed' | 'color' | 'none';

const PARAMETER_HEADER_SIZE = { colorSpeed: 7, speed: 3, color: 4, none: 0 } as const;

function selectParameterHeader(cur: ArgCursor, rgba: boolean): ParameterHeader {
  const layouts: readonly ParameterHeader[] = rgba
    ? ['speed', 'colorSpeed', 'color', 'none']
    : ['colorSpeed', 'color', 'speed', 'none'];
  let numericExpression: ParameterHeader | undefined;
  for (const layout of layouts) {
    const expressionIndex = cur.idx + PARAMETER_HEADER_SIZE[layout] + 2;
    const expression = cur.toks[expressionIndex];
    if (!expression || !cur.toks.slice(cur.idx, expressionIndex).every(
      (token) => Number.isFinite(numberToken(token)),
    )) continue;
    if (!Number.isFinite(numberToken(expression))) return layout;
    numericExpression ??= layout;
  }
  return numericExpression ?? layouts[0]!;
}

function parseParameterFamily(familyRaw: string, cur: ArgCursor, ctx: Ctx): ParsedUnit {
  const family = familyRaw.replace(/-/g, '').toLowerCase();
  // `rgbatick*` contains but does not start with `tick`, so membership tests
  // (not prefix tests) classify the family correctly (spec §7.2).
  const rgba = family.startsWith('rgba');
  const tick = family.includes('tick');
  const polar = family.includes('polar');

  const particleTok = cur.next();
  if (!particleTok) return argErr(ctx, 'missing <particle>');
  const pos = readPos3(cur, ctx);
  if (!Array.isArray(pos)) return pos;

  const header = selectParameterHeader(cur, rgba);
  let color: [number, number, number, number] | undefined;
  if (header === 'colorSpeed' || header === 'color') {
    const parsed = readColor4(cur, ctx);
    if (!Array.isArray(parsed)) return parsed;
    color = parsed;
  }
  let speed: [number, number, number] | undefined;
  if (header === 'colorSpeed' || header === 'speed') {
    const parsed = readVec3(cur, 'speed', ctx);
    if (!Array.isArray(parsed)) return parsed;
    speed = parsed;
  }

  const begin = readNumber(cur, 'begin', ctx);
  if (typeof begin !== 'number') return begin;
  const end = readNumber(cur, 'end', ctx);
  if (typeof end !== 'number') return end;
  const exprTok = cur.next();
  if (!exprTok) return argErr(ctx, 'missing <expression>');
  const paramExpr = stripSentinel(exprTok.text);
  let step = 0.1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const s = readNumber(cur, 'step', ctx);
    if (typeof s !== 'number') return s;
    step = s;
  }
  let cpt = 10;
  if (tick && !cur.done() && !cur.peek()!.quoted) {
    const c = readInteger(cur, 'cpt', ctx);
    if (typeof c !== 'number') return c;
    cpt = c;
  }
  let age: number | undefined;
  if (!cur.done() && !cur.peek()!.quoted) {
    const a = readInteger(cur, 'age', ctx);
    if (typeof a !== 'number') return a;
    age = a;
  }
  let expression: string | undefined;
  if (!cur.done()) {
    const e = readString(cur, 'speedExpression', ctx);
    if (typeof e !== 'string') return e;
    expression = stripSentinel(e);
  }
  let speedStep = 1;
  if (!cur.done() && !cur.peek()!.quoted) {
    const s = readNumber(cur, 'speedStep', ctx);
    if (typeof s !== 'number') return s;
    speedStep = s;
  }
  const group = readGroupOpt(cur);
  return {
    kind: 'parameter',
    family: family as Family,
    particle: particleTok.text,
    posTokens: pos as [string, string, string],
    color,
    speed,
    begin: begin as number,
    end: end as number,
    step,
    tick,
    cpt,
    age,
    expression,
    paramExpr,
    speedStep,
    group,
  };
}
