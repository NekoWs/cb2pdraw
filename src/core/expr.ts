/**
 * MOD particle-expression language: lexer, parser, constant evaluator and
 * translator to ParticleDrawing formula syntax (spec §6).
 *
 * Pure TypeScript, no I/O. Diagnostics are reported through hooks so the
 * caller decides how to surface them.
 */

import { DIAG, type Diagnostic } from './diagnostics.js';
import { fmt } from './format.js';

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

export type Expr =
  | { k: 'num'; text: string; v: number }
  | { k: 'id'; name: string }
  | { k: 'un'; op: string; e: Expr }
  | { k: 'bin'; op: string; a: Expr; b: Expr }
  | { k: 'tern'; c: Expr; a: Expr; b: Expr }
  | { k: 'call'; name: string; args: Expr[] }
  | { k: 'tuple'; items: Expr[] };

export type Stmt =
  | { k: 'assign'; targets: string[]; values: Expr[] }
  | { k: 'expr'; e: Expr };

export type Program = Stmt[];

/** Thrown on syntax errors; the caller degrades the whole unit to a comment. */
export class ExprParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExprParseError';
  }
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

interface Tok {
  t: 'num' | 'id' | 'op' | 'eof';
  v: string; // numeric value for 'num', text otherwise
}

const OPS_LONG = ['<=', '>=', '==', '!=', '&&', '||'];
const OPS_SHORT = ['?', ':', '=', '<', '>', '+', '-', '*', '/', '%', '^', '!', '(', ')', ',', ';'];

// Sticky regexes: `^` must NOT be used (it would only match input position 0
// and break every token after the first). Hex alternative comes first so
// `0x1F` is not split into `0` + identifier `x1F`.
const NUM_RE = /(?:0[xX][0-9a-fA-F]+)|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const ID_RE = /[A-Za-z_][A-Za-z0-9_]*/y;

export function lexExpression(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(src);
    if (m && (i === 0 || !/[A-Za-z0-9_.]/.test(src[i - 1]!) || src[i - 1] === '.')) {
      // Only treat as number when not immediately after an identifier char
      // (avoids splitting things like `a1`), and keep leading-dot decimals.
      const text = m[0];
      const v = text.startsWith('0x') || text.startsWith('0X')
        ? Number.parseInt(text.slice(2), 16)
        : Number.parseFloat(text);
      if (!Number.isFinite(v)) throw new ExprParseError(`number '${text}' is out of range at offset ${i}`);
      toks.push({ t: 'num', v: String(v) });
      i += text.length;
      continue;
    }
    ID_RE.lastIndex = i;
    const im = ID_RE.exec(src);
    if (im) {
      toks.push({ t: 'id', v: im[0] });
      i += im[0].length;
      continue;
    }
    const long = OPS_LONG.find((o) => src.startsWith(o, i));
    if (long) {
      toks.push({ t: 'op', v: long });
      i += long.length;
      continue;
    }
    if (OPS_SHORT.includes(ch)) {
      toks.push({ t: 'op', v: ch });
      i++;
      continue;
    }
    // MOD boolean predicates join with a single `&` / `|` between
    // comparisons (e.g. `(p<0.05)&(q<8)`). They stay distinct from the
    // `&&`/`||` tokens (own precedence levels) and are remapped to
    // logical ops in constant eval and in translation.
    if (ch === '&' || ch === '|') {
      toks.push({ t: 'op', v: ch });
      i++;
      continue;
    }
    throw new ExprParseError(`unexpected character '${ch}' at offset ${i}`);
  }
  toks.push({ t: 'eof', v: '' });
  return toks;
}

// ---------------------------------------------------------------------------
// Parser (Pratt-ish, precedence climbing)
// ---------------------------------------------------------------------------

class Parser {
  private toks: Tok[];
  private pos = 0;

  constructor(src: string) {
    this.toks = lexExpression(src);
  }

  parseProgram(): Program {
    const prog: Program = [];
    while (!this.atEnd()) {
      prog.push(this.parseStatement());
      if (this.peekIs('op', ';')) {
        this.pos++;
      } else if (!this.atEnd()) {
        throw new ExprParseError(`expected ';' at offset ${this.pos}`);
      }
    }
    return prog;
  }

  private atEnd(): boolean {
    return this.toks[this.pos]!.t === 'eof';
  }

  private peekIs(t: Tok['t'], v?: string): boolean {
    const tok = this.toks[this.pos]!;
    return tok.t === t && (v === undefined || tok.v === v);
  }

  private next(): Tok {
    return this.toks[this.pos++]!;
  }

  private expectOp(v: string): void {
    if (!this.peekIs('op', v)) {
      throw new ExprParseError(`expected '${v}'`);
    }
    this.pos++;
  }

  private parseStatement(): Stmt {
    // Try target-list assignment with backtracking.
    const save = this.pos;
    try {
      const targets = this.tryTargetList();
      if (targets && this.peekIs('op', '=')) {
        this.pos++; // consume '='
        const values = this.parseValueList();
        return { k: 'assign', targets, values };
      }
    } catch {
      // fall through to expression statement
    }
    this.pos = save;
    return { k: 'expr', e: this.parseExpr() };
  }

  /** ident | ident,ident,... | (ident,ident,...) followed by nothing yet. */
  private tryTargetList(): string[] | null {
    const names: string[] = [];
    if (this.peekIs('op', '(')) {
      this.pos++;
      if (!this.peekIs('id')) throw new ExprParseError('expected identifier in tuple target');
      while (true) {
        names.push(this.next().v);
        if (this.peekIs('op', ',')) {
          this.pos++;
          continue;
        }
        break;
      }
      this.expectOp(')');
    } else {
      if (!this.peekIs('id')) return null;
      names.push(this.next().v);
      while (this.peekIs('op', ',')) {
        this.pos++;
        if (!this.peekIs('id')) throw new ExprParseError('expected identifier after ","');
        names.push(this.next().v);
      }
    }
    return names;
  }

  /** Comma-separated RHS values (top-level commas split values). */
  private parseValueList(): Expr[] {
    const vals: Expr[] = [this.parseExpr()];
    while (this.peekIs('op', ',')) {
      // A top-level comma here would only be legal as a value separator;
      // but a trailing ',' before ';' or eof is an error.
      this.pos++;
      if (this.peekIs('op', ';') || this.atEnd()) {
        throw new ExprParseError('dangling "," in value list');
      }
      vals.push(this.parseExpr());
    }
    return vals;
  }

  // Precedence (low → high): ?:  ||  &&  |  &  ==/!=  rel  +-  */%  unary  ^
  private parseExpr(): Expr {
    return this.parseTernary();
  }

  private parseTernary(): Expr {
    const c = this.parseBin(0);
    if (this.peekIs('op', '?')) {
      this.pos++;
      const a = this.parseTernary();
      this.expectOp(':');
      const b = this.parseTernary();
      return { k: 'tern', c, a, b };
    }
    return c;
  }

  private static readonly LEVELS: string[][] = [
    ['||'],
    ['&&'],
    ['|'],
    ['&'],
    ['==', '!='],
    ['<', '>', '<=', '>='],
    ['+', '-'],
    ['*', '/', '%'],
  ];

  private parseBin(level: number): Expr {
    if (level >= Parser.LEVELS.length) return this.parseUnary();
    let a = this.parseBin(level + 1);
    while (this.peekIs('op') && Parser.LEVELS[level]!.includes(this.toks[this.pos]!.v)) {
      const op = this.next().v;
      const b = this.parseBin(level + 1);
      a = { k: 'bin', op, a, b };
    }
    return a;
  }

  private parseUnary(): Expr {
    if (this.peekIs('op', '!') || this.peekIs('op', '-') || this.peekIs('op', '+')) {
      const op = this.next().v;
      return { k: 'un', op, e: this.parseUnary() };
    }
    return this.parsePow();
  }

  private parsePow(): Expr {
    const a = this.parsePrimary();
    if (this.peekIs('op', '^')) {
      this.pos++;
      const b = this.parseUnary(); // right-associative, binds looser than unary on RHS
      return { k: 'bin', op: '^', a, b };
    }
    return a;
  }

  private parsePrimary(): Expr {
    const tok = this.toks[this.pos]!;
    if (tok.t === 'num') {
      this.pos++;
      return { k: 'num', text: tok.v, v: Number(tok.v) };
    }
    if (tok.t === 'id') {
      this.pos++;
      if (this.peekIs('op', '(')) {
        this.pos++;
        const args: Expr[] = [];
        if (!this.peekIs('op', ')')) {
          args.push(this.parseExpr());
          while (this.peekIs('op', ',')) {
            this.pos++;
            args.push(this.parseExpr());
          }
        }
        this.expectOp(')');
        return { k: 'call', name: tok.v, args };
      }
      return { k: 'id', name: tok.v };
    }
    if (tok.t === 'op' && tok.v === '(') {
      this.pos++;
      const first = this.parseExpr();
      if (this.peekIs('op', ',')) {
        const items: Expr[] = [first];
        while (this.peekIs('op', ',')) {
          this.pos++;
          items.push(this.parseExpr());
        }
        this.expectOp(')');
        return { k: 'tuple', items };
      }
      this.expectOp(')');
      return first;
    }
    throw new ExprParseError(`unexpected token '${tok.v || tok.t}'`);
  }
}

export function parseExpression(src: string): Program {
  return new Parser(src).parseProgram();
}

// ---------------------------------------------------------------------------
// Tuple normalization (component-wise arithmetic only)
// ---------------------------------------------------------------------------

const TUPLE_ARITH = new Set(['+', '-', '*', '/', '^']);

/**
 * Rewrite binary/unary nodes with tuple operands into tuples of nodes for
 * component-wise arithmetic. Comparisons/logic/calls over tuples are errors.
 */
export function normalizeTuples(e: Expr): Expr {
  switch (e.k) {
    case 'num':
    case 'id':
      return e;
    case 'un': {
      const inner = normalizeTuples(e.e);
      if (inner.k === 'tuple') {
        if (e.op === '-') return { k: 'tuple', items: inner.items.map((it) => ({ k: 'un', op: '-', e: it })) };
        throw new ExprParseError(`unary '${e.op}' over tuple is not supported`);
      }
      return { k: 'un', op: e.op, e: inner };
    }
    case 'bin': {
      const a = normalizeTuples(e.a);
      const b = normalizeTuples(e.b);
      if (a.k === 'tuple' || b.k === 'tuple') {
        if (!TUPLE_ARITH.has(e.op)) {
          throw new ExprParseError(`operator '${e.op}' over tuple is not supported`);
        }
        let items: Expr[];
        if (a.k === 'tuple' && b.k === 'tuple') {
          if (a.items.length !== b.items.length) {
            throw new ExprParseError('tuple lengths differ in binary operation');
          }
          items = a.items.map((it, i) => ({ k: 'bin', op: e.op, a: it, b: b.items[i]! }));
        } else if (a.k === 'tuple') {
          items = a.items.map((it) => ({ k: 'bin', op: e.op, a: it, b }));
        } else if (b.k === 'tuple') {
          items = b.items.map((it) => ({ k: 'bin', op: e.op, a, b: it }));
        } else {
          throw new ExprParseError('internal: expected tuple operand in binary operation');
        }
        return { k: 'tuple', items };
      }
      return { k: 'bin', op: e.op, a, b };
    }
    case 'tern': {
      const c = normalizeTuples(e.c);
      const a = normalizeTuples(e.a);
      const b = normalizeTuples(e.b);
      if (c.k === 'tuple') throw new ExprParseError('condition of ternary must not be a tuple');
      return { k: 'tern', c, a, b };
    }
    case 'call': {
      const args = e.args.map(normalizeTuples);
      if (args.some((a) => a.k === 'tuple')) {
        throw new ExprParseError(`call '${e.name}' does not accept tuple arguments`);
      }
      return { k: 'call', name: e.name, args };
    }
    case 'tuple':
      return { k: 'tuple', items: e.items.map(normalizeTuples) };
  }
}

/** Flatten a statement's value list, expanding tuple literals. Returns the
 *  effective values plus a diagnostic when arity mismatches or broadcasting. */
export function flattenValues(
  values: Expr[],
  targetCount: number,
): { values: Expr[]; notes: string[] } {
  const notes: string[] = [];
  let flat: Expr[] = [];
  for (const v of values) {
    let nv: Expr;
    try {
      nv = normalizeTuples(v);
    } catch (error) {
      if (!(error instanceof ExprParseError)) throw error;
      // The scalar translator diagnoses the offending value while retaining
      // the other assignments in this statement.
      flat.push(v);
      continue;
    }
    if (nv.k === 'tuple') flat.push(...nv.items);
    else flat.push(nv);
  }
  if (flat.length === targetCount) return { values: flat, notes };
  if (flat.length === 1 && targetCount > 1) {
    notes.push(`scalar broadcast to ${targetCount} targets`);
    return { values: Array.from({ length: targetCount }, () => flat[0]!), notes };
  }
  const n = Math.min(flat.length, targetCount);
  notes.push(`tuple arity mismatch (${flat.length} values vs ${targetCount} targets), paired ${n}`);
  if (flat.length < targetCount) {
    flat = [...flat, ...Array.from({ length: targetCount - flat.length }, () => ({ k: 'num', text: '0', v: 0 } as Expr))];
  }
  return { values: flat.slice(0, targetCount), notes };
}

// ---------------------------------------------------------------------------
// Constant evaluation (iron law C: static-first optimistic extraction)
// ---------------------------------------------------------------------------

const MATH_BIN: Record<string, (a: number, b: number) => number> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '%': (a, b) => a % b,
  '^': (a, b) => Math.pow(a, b),
  '&&': (a, b) => (a !== 0 && b !== 0 ? 1 : 0),
  '||': (a, b) => (a !== 0 || b !== 0 ? 1 : 0),
  '&': (a, b) => (a !== 0 && b !== 0 ? 1 : 0),
  '|': (a, b) => (a !== 0 || b !== 0 ? 1 : 0),
  '==': (a, b) => (a === b ? 1 : 0),
  '!=': (a, b) => (a !== b ? 1 : 0),
  '<': (a, b) => (a < b ? 1 : 0),
  '>': (a, b) => (a > b ? 1 : 0),
  '<=': (a, b) => (a <= b ? 1 : 0),
  '>=': (a, b) => (a >= b ? 1 : 0),
};

const MATH_UN: Record<string, (a: number) => number> = {
  '!': (a) => (a === 0 ? 1 : 0),
  '-': (a) => -a,
  '+': (a) => a,
};

const MATH_CALLS: Record<string, (...args: number[]) => number> = {
  abs: Math.abs,
  acos: Math.acos,
  asin: Math.asin,
  atan: Math.atan,
  atan2: Math.atan2,
  ceil: Math.ceil,
  cos: Math.cos,
  exp: Math.exp,
  floor: Math.floor,
  log: Math.log,
  log10: (x) => Math.log(x) / Math.log(10),
  ln: Math.log,
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  round: Math.round,
  sign: Math.sign,
  signum: Math.sign,
  sin: Math.sin,
  sqrt: Math.sqrt,
  tan: Math.tan,
  trunc: Math.trunc,
  toRadians: (x) => x * (Math.PI / 180),
  toDegrees: (x) => x * (180 / Math.PI),
  int: Math.trunc,
  float: (x) => x,
  bool: (x) => Number(x !== 0),
  fract: (x) => x - Math.floor(x),
  mod: (x, y) => x - y * Math.floor(x / y),
  mix: (a, b, t) => a + (b - a) * t,
  lerp: (a, b, t) => a + (b - a) * t,
  ease_linear: (a, b, t) => a + (b - a) * t,
};

// Recipe formulas share these arities across the game and the Viewer.
const CALL_ARITIES = new Map<string, readonly number[]>([
  ...[
    'abs', 'acos', 'asin', 'atan', 'ceil', 'cos', 'exp', 'floor', 'log', 'log10',
    'round', 'sign', 'sin', 'sqrt', 'tan', 'trunc', 'ln', 'int', 'float', 'bool',
    'fract', 'rand', 'signum', 'toRadians', 'toDegrees',
  ].map((name) => [name, [1]] as const),
  ...['atan2', 'max', 'min', 'pow', 'mod', 'step', 'norm', 'hash', 'vec2']
    .map((name) => [name, [2]] as const),
  ...['clamp', 'mix', 'lerp', 'smoothstep', 'ease_linear', 'ease_in_out',
    'ease_out_back', 'vec', 'vec3', 'rgb']
    .map((name) => [name, [3]] as const),
  ['random', [0]],
  ['vec4', [4]],
  ['color', [3, 4]],
  ['noise', [3, 4]],
  ['fbm', [3, 4, 5]],
  ['map_range', [5]],
  ['remap', [5]],
]);

const LOGICAL_OPERATORS = new Set(['&', '&&', '|', '||']);
const COMPARISON_OPERATORS = new Set(['==', '!=', '<', '>', '<=', '>=']);

function finiteValue(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

/** Evaluate to a finite constant, or null when a required value is unavailable. */
export function evalConst(e: Expr, env: ReadonlyMap<string, number>): number | null {
  switch (e.k) {
    case 'num':
      return finiteValue(e.v);
    case 'id': {
      const v = env.get(e.name);
      if (v !== undefined) return finiteValue(v);
      if (e.name === 'true') return 1;
      if (e.name === 'false') return 0;
      return null;
    }
    case 'un': {
      const a = evalConst(e.e, env);
      if (a === null) return null;
      const f = MATH_UN[e.op];
      return f ? finiteValue(f(a)) : null;
    }
    case 'bin': {
      const a = evalConst(e.a, env);
      if (a === null) return null;
      if ((e.op === '&&' || e.op === '&') && a === 0) return 0;
      if ((e.op === '||' || e.op === '|') && a !== 0) return 1;
      const b = evalConst(e.b, env);
      if (b === null) return null;
      const f = MATH_BIN[e.op];
      return f ? finiteValue(f(a, b)) : null;
    }
    case 'tern': {
      const c = evalConst(e.c, env);
      if (c === null) return null;
      return c !== 0 ? evalConst(e.a, env) : evalConst(e.b, env);
    }
    case 'call': {
      if (!CALL_ARITIES.get(e.name)?.includes(e.args.length) || !Object.hasOwn(MATH_CALLS, e.name)) return null;
      const f = MATH_CALLS[e.name];
      if (!f) return null;
      const args: number[] = [];
      for (const a of e.args) {
        const v = evalConst(a, env);
        if (v === null) return null;
        args.push(v);
      }
      return finiteValue(f(...args));
    }
    case 'tuple':
      return null;
  }
}

/** True when the expression tree contains a random() call. */
export function hasRandom(e: Expr): boolean {
  switch (e.k) {
    case 'num':
    case 'id':
      return false;
    case 'un':
      return hasRandom(e.e);
    case 'bin':
      return hasRandom(e.a) || hasRandom(e.b);
    case 'tern':
      return hasRandom(e.c) || hasRandom(e.a) || hasRandom(e.b);
    case 'call':
      return e.name === 'random' || e.args.some(hasRandom);
    case 'tuple':
      return e.items.some(hasRandom);
  }
}

/** Collect all referenced identifiers (including function names at call
 *  sites). For pure READ-id scans use `collectReadIds` below. */
export function collectIds(e: Expr, out: Set<string>): void {
  switch (e.k) {
    case 'num':
      return;
    case 'id':
      out.add(e.name);
      return;
    case 'un':
      collectIds(e.e, out);
      return;
    case 'bin':
      collectIds(e.a, out);
      collectIds(e.b, out);
      return;
    case 'tern':
      collectIds(e.c, out);
      collectIds(e.a, out);
      collectIds(e.b, out);
      return;
    case 'call':
      out.add(e.name);
      e.args.forEach((a) => collectIds(a, out));
      return;
    case 'tuple':
      e.items.forEach((it) => collectIds(it, out));
      return;
  }
}

/** Collect only identifier READS (no call names): the correct basis for
 *  write/read-order scans and pre-bind detection (Bug 2). */
export function collectReadIds(e: Expr, out: Set<string>): void {
  switch (e.k) {
    case 'num':
      return;
    case 'id':
      out.add(e.name);
      return;
    case 'un':
      collectReadIds(e.e, out);
      return;
    case 'bin':
      collectReadIds(e.a, out);
      collectReadIds(e.b, out);
      return;
    case 'tern':
      collectReadIds(e.c, out);
      collectReadIds(e.a, out);
      collectReadIds(e.b, out);
      return;
    case 'call':
      e.args.forEach((a) => collectReadIds(a, out));
      return;
    case 'tuple':
      e.items.forEach((it) => collectReadIds(it, out));
      return;
  }
}

/** First-write/first-read statement indices per identifier (Bug 2 pre-bind
 *  detection; benchmarks §6). A target whose first READ comes at or before
 *  its first WRITE must bind to a seeded state slot so the early read sees
 *  0 (unwritten-field default) instead of an engine-input passthrough; a
 *  pure-read name (no write anywhere) is never pre-bound and falls through
 *  to the caller's binds (namespace fallback / engine passthrough).
 *  Assignment targets contribute to firstWrite ONLY — see the loop below. */
export function scanWriteReadOrder(program: Program | null): {
  firstWrite: Map<string, number>;
  firstRead: Map<string, number>;
  everRead: Set<string>;
} {
  const firstWrite = new Map<string, number>();
  const firstRead = new Map<string, number>();
  const everRead = new Set<string>();
  if (program === null) return { firstWrite, firstRead, everRead };
  program.forEach((stmt, idx) => {
    const reads = new Set<string>();
    if (stmt.k === 'expr') {
      collectReadIds(stmt.e, reads);
    } else {
      stmt.values.forEach((v) => collectReadIds(v, reads));
      // Targets count as WRITES only — never as reads. Counting them would
      // make every written target "read" itself at its own write index
      // (firstRead === firstWrite), so an `rIdx <= wIdx` pre-bind test would
      // claim every target; pure-write targets must also stay out of everRead
      // so dead-state elimination can prune them.
      stmt.targets.forEach((t) => {
        if (!firstWrite.has(t)) firstWrite.set(t, idx);
      });
    }
    reads.forEach((id) => {
      everRead.add(id);
      if (!firstRead.has(id)) firstRead.set(id, idx);
    });
  });
  return { firstWrite, firstRead, everRead };
}

// ---------------------------------------------------------------------------
// Algebraic simplification pre-pass (benchmark §2: strength reduction +
// constant folding). Applied at translation entry points that feed hot
// per-particle/per-tick text (conditional predicate, flat-E right-hand
// sides); the block/parameter/static translators keep the raw AST so their
// output stays byte-identical.
// ---------------------------------------------------------------------------

/** Calls that must not be duplicated or rearranged: non-deterministic
 *  (random()/rand()/hash()) or unbounded-magnitude (noise()/fbm()) sources.
 *  `hasRandom` only knows `random`; these guards are deliberately broader. */
const NON_SIMPLIFIABLE_CALLS = new Set(['random', 'rand', 'hash', 'noise', 'fbm']);

export function hasNonsimplifiableCall(e: Expr): boolean {
  switch (e.k) {
    case 'num':
    case 'id':
      return false;
    case 'un':
      return hasNonsimplifiableCall(e.e);
    case 'bin':
      return hasNonsimplifiableCall(e.a) || hasNonsimplifiableCall(e.b);
    case 'tern':
      return hasNonsimplifiableCall(e.c) || hasNonsimplifiableCall(e.a) || hasNonsimplifiableCall(e.b);
    case 'call':
      return NON_SIMPLIFIABLE_CALLS.has(e.name) || e.args.some(hasNonsimplifiableCall);
    case 'tuple':
      return e.items.some(hasNonsimplifiableCall);
  }
}

/** True when multiplying a subtree by 0 is guaranteed to yield 0. Rejects
 *  arithmetic that can overflow, division, remainder, exponentiation and
 *  calls: `0 * Infinity` and `0 * NaN` produce NaN. */
function isZeroSafe(e: Expr): boolean {
  switch (e.k) {
    case 'num':
    case 'id':
      return true;
    case 'un':
      return isZeroSafe(e.e);
    case 'bin':
      return (LOGICAL_OPERATORS.has(e.op) || COMPARISON_OPERATORS.has(e.op))
        && isZeroSafe(e.a) && isZeroSafe(e.b);
    case 'tern':
      return isZeroSafe(e.c) && isZeroSafe(e.a) && isZeroSafe(e.b);
    case 'call':
      return false;
    case 'tuple':
      return e.items.every(isZeroSafe);
  }
}

/**
 * Value-preserving algebraic simplification, bottom-up:
 *  - `base^2` → `base * base` when the exponent is the literal 2 and the
 *    base contains no non-simplifiable call (IEEE: `pow(x,2)` and `x*x`
 *    agree bit-for-bit for every finite x, and Inf/NaN/±0 map identically);
 *  - `0+e`, `e+0`, `e-0` → `e`; `0-e` → `-e` (exact: `0-e === -e` in IEEE);
 *  - `1*e`, `e*1`, `e/1` → `e` (exact for all finite/Inf/NaN inputs);
 *  - `0*e` → `0` only when `isZeroSafe(e)` (see above);
 *  - unary `+e` → `e` (the `(+…)` wrapper is pure noise); unary `-`/`!` kept.
 * The result is a fresh tree; inputs are never mutated.
 */
export function simplifyExpr(e: Expr): Expr {
  switch (e.k) {
    case 'num':
    case 'id':
      return e;
    case 'un': {
      const inner = simplifyExpr(e.e);
      if (e.op === '+') return inner;
      return { k: 'un', op: e.op, e: inner };
    }
    case 'bin': {
      const a = simplifyExpr(e.a);
      const b = simplifyExpr(e.b);
      const aNum = a.k === 'num' ? a : undefined;
      const bNum = b.k === 'num' ? b : undefined;
      switch (e.op) {
        case '^':
          if (bNum !== undefined && bNum.v === 2 && !hasNonsimplifiableCall(a)) {
            return { k: 'bin', op: '*', a, b: a };
          }
          return { k: 'bin', op: '^', a, b };
        case '+':
          if (aNum !== undefined && aNum.v === 0) return b;
          if (bNum !== undefined && bNum.v === 0) return a;
          return { k: 'bin', op: '+', a, b };
        case '-':
          if (bNum !== undefined && bNum.v === 0) return a;
          if (aNum !== undefined && aNum.v === 0) return { k: 'un', op: '-', e: b };
          return { k: 'bin', op: '-', a, b };
        case '*':
          if (aNum !== undefined && aNum.v === 1) return b;
          if (bNum !== undefined && bNum.v === 1) return a;
          if (
            (aNum !== undefined && aNum.v === 0 && isZeroSafe(b)) ||
            (bNum !== undefined && bNum.v === 0 && isZeroSafe(a))
          ) {
            return { k: 'num', text: '0', v: 0 };
          }
          return { k: 'bin', op: '*', a, b };
        case '/':
          if (bNum !== undefined && bNum.v === 1) return a;
          return { k: 'bin', op: '/', a, b };
        default:
          return { k: 'bin', op: e.op, a, b };
      }
    }
    case 'tern':
      return { k: 'tern', c: simplifyExpr(e.c), a: simplifyExpr(e.a), b: simplifyExpr(e.b) };
    case 'call':
      return { k: 'call', name: e.name, args: e.args.map(simplifyExpr) };
    case 'tuple':
      return { k: 'tuple', items: e.items.map(simplifyExpr) };
  }
}

// ---------------------------------------------------------------------------
// Translation to pdraw formulas (spec §6.1)
// ---------------------------------------------------------------------------

export interface TranslateCtx {
  /** Resolve a bare identifier to a pdraw expression string, or undefined. */
  bind(name: string): string | undefined;
  /** Unknown identifier hook (diagnostics). */
  unknownId(name: string): void;
  /** random() hook: record usage and return the full deterministic rand() expr. */
  random(): string;
}

const CALL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['mix', 'ease_linear'],
  ['lerp', 'ease_linear'],
  ['trunc', 'int'],
  ['rgb', 'vec3'],
  ['signum', 'sign'],
]);

/** Functions whose names can be emitted directly after arity validation. */
export const PASSTHROUGH_CALLS = new Set([...CALL_ARITIES.keys()].filter(
  (name) => !['random', 'log10', 'toRadians', 'toDegrees'].includes(name) && !CALL_ALIASES.has(name),
));

function booleanResult(source: string, asPredicate: boolean): string {
  return asPredicate ? source : `(${source} ? 1 : 0)`;
}

function invalidScalarTuple(ctx: TranslateCtx): string {
  ctx.unknownId('tuple in scalar expression');
  return '0';
}

export function translateExpr(e: Expr, ctx: TranslateCtx, asPredicate = false): string {
  switch (e.k) {
    case 'num':
      if (Number.isFinite(e.v)) return fmt(e.v);
      ctx.unknownId('non-finite number');
      return '0';
    case 'id': {
      const bound = ctx.bind(e.name);
      if (!asPredicate && (e.name === 'true' || e.name === 'false') && (bound === undefined || bound === e.name)) {
        return e.name === 'true' ? '1' : '0';
      }
      if (bound !== undefined) return bound;
      if (e.name === 'true' || e.name === 'false') return e.name;
      // v1.3 narrowing (spec §6.1/§8): an unbound read degrades to the
      // compile-time constant `0` — never emitted verbatim, because a bare
      // unknown identifier hard-fails the target validator. Built-in/legacy
      // passthrough names resolve inside ctx.bind and never reach here.
      ctx.unknownId(e.name);
      return '0';
    }
    case 'un': {
      if (e.e.k === 'tuple') return invalidScalarTuple(ctx);
      if (e.op === '!') return booleanResult(`!(${translateExpr(e.e, ctx, true)})`, asPredicate);
      const inner = translateExpr(e.e, ctx);
      if (e.op === '-') return `(-${inner})`;
      return `(+${inner})`;
    }
    case 'bin': {
      if (e.a.k === 'tuple' || e.b.k === 'tuple') return invalidScalarTuple(ctx);
      const logical = LOGICAL_OPERATORS.has(e.op);
      const a = translateExpr(e.a, ctx, logical);
      const b = translateExpr(e.b, ctx, logical);
      if (e.op === '^') return `pow(${a}, ${b})`;
      const op = e.op === '&' ? '&&' : e.op === '|' ? '||' : e.op;
      const source = `(${a} ${op} ${b})`;
      return logical || COMPARISON_OPERATORS.has(op) ? booleanResult(source, asPredicate) : source;
    }
    case 'tern':
      if (e.c.k === 'tuple' || e.a.k === 'tuple' || e.b.k === 'tuple') return invalidScalarTuple(ctx);
      return `(${translateExpr(e.c, ctx, true)} ? ${translateExpr(e.a, ctx, asPredicate)} : ${translateExpr(e.b, ctx, asPredicate)})`;
    case 'call': {
      if (!CALL_ARITIES.get(e.name)?.includes(e.args.length)) {
        ctx.unknownId(e.name + '()');
        return '0';
      }
      if (e.name === 'random') return ctx.random();
      if (e.args.some((arg) => arg.k === 'tuple')) return invalidScalarTuple(ctx);
      const args = e.args.map((a) => translateExpr(a, ctx));
      if (e.name === 'log10') return `(log(${args[0]}) / log(10))`;
      if (e.name === 'toRadians') return `(${args[0]} * DEG2RAD)`;
      if (e.name === 'toDegrees') return `(${args[0]} * RAD2DEG)`;
      if (e.name === 'color' && args.length === 3) args.push('1');
      const source = `${CALL_ALIASES.get(e.name) ?? e.name}(${args.join(', ')})`;
      return e.name === 'bool' ? booleanResult(source, asPredicate) : source;
    }
    case 'tuple':
      return invalidScalarTuple(ctx);
  }
}

// ---------------------------------------------------------------------------
// Field name catalogs (spec §6.2)
// ---------------------------------------------------------------------------

/** MOD ParticleStruct fields readable/writable in expressions. */
export const MOD_FIELDS = new Set([
  'x', 'y', 'z',
  'vx', 'vy', 'vz',
  't', 'age', 'life',
  's1', 's2', 'dis', 'ddis', 'ds1', 'ds2',
  'dx', 'dy', 'dz',
  'cx', 'cy', 'cz',
  'cr', 'cg', 'cb', 'alpha',
  'destroy',
]);

export const VELOCITY_FIELDS = new Set(['vx', 'vy', 'vz']);
export const COLOR_FIELDS = new Set(['cr', 'cg', 'cb', 'alpha']);

/** Fields whose writes are recorded (no motion/visibility effect) in a
 *  customMove speed-expression context. */
export const RECORD_ONLY_FIELDS = new Set([
  'x', 'y', 'z', 's1', 's2', 'dis', 'ddis', 'ds1', 'ds2',
  'dx', 'dy', 'dz', 'cx', 'cy', 'cz', 'age', 'life',
]);

/** Emit a diagnostic array entry (helper used by translators). */
export function diag(line: number, code: string, severity: 'warning' | 'info', message: string): Diagnostic {
  return { line, code, severity, message };
}

/** Number literal formatting re-export for translators that need floats. */
export { fmt };

export const _DIAG_CODES = DIAG;
