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
      if (!this.peekIs('id')) return null;
      while (true) {
        names.push(this.next().v);
        if (this.peekIs('op', ',')) {
          this.pos++;
          continue;
        }
        break;
      }
      if (!this.peekIs('op', ')')) return null;
      this.pos++;
    } else {
      if (!this.peekIs('id')) return null;
      names.push(this.next().v);
      while (this.peekIs('op', ',')) {
        this.pos++;
        if (!this.peekIs('id')) return null;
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

  private static readonly BINARY_PRECEDENCE = new Map([
    ['||', 0], ['&&', 1], ['|', 2], ['&', 3], ['==', 4], ['!=', 4],
    ['<', 5], ['>', 5], ['<=', 5], ['>=', 5], ['+', 6], ['-', 6],
    ['*', 7], ['/', 7], ['%', 7],
  ]);

  private parseBin(minPrecedence: number): Expr {
    let a = this.parseUnary();
    while (this.peekIs('op')) {
      const op = this.toks[this.pos]!.v;
      const precedence = Parser.BINARY_PRECEDENCE.get(op);
      if (precedence === undefined || precedence < minPrecedence) break;
      this.pos++;
      const b = this.parseBin(precedence + 1);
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
  hypot: (x, y, z) => Math.sqrt(z === undefined ? x * x + y * y : x * x + y * y + z * z),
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
  ...['atan2', 'max', 'min', 'pow', 'mod', 'step', 'norm', 'hash', 'vec2', 'distance']
    .map((name) => [name, [2]] as const),
  ...['clamp', 'mix', 'lerp', 'smoothstep', 'ease_linear', 'ease_in_out',
    'ease_out_back', 'vec', 'vec3', 'rgb', 'spherical', 'hsv']
    .map((name) => [name, [3]] as const),
  ['random', [0]],
  ['hypot', [2, 3]],
  ['polar', [2, 3]],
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
// Algebraic simplification on the legacy tree before formula lowering.
// ---------------------------------------------------------------------------

/** Calls that must not be duplicated or rearranged: non-deterministic
 *  (random()/rand()/hash()) or unbounded-magnitude (noise()/fbm()) sources.
 *  `hasRandom` only knows `random`; these guards are deliberately broader. */
const NON_SIMPLIFIABLE_CALLS = new Set(['random', 'rand', 'hash', 'noise', 'fbm']);
const SCALAR_CALLS = new Set([
  ...Object.keys(MATH_CALLS),
  'clamp', 'step', 'norm', 'smoothstep', 'ease_in_out', 'ease_out_back',
  'map_range', 'remap', 'length', 'distance',
]);

function defaultScalarId(name: string): boolean {
  return name !== 'pos' && name !== 'color' && name !== 'initial' && name !== 'initial.pos';
}

export function isScalar(e: Expr, isScalarId = defaultScalarId): boolean {
  switch (e.k) {
    case 'num':
      return true;
    case 'id':
      return isScalarId(e.name);
    case 'un':
      return e.op === '!' || isScalar(e.e, isScalarId);
    case 'bin':
      return COMPARISON_OPERATORS.has(e.op) || LOGICAL_OPERATORS.has(e.op)
        || (isScalar(e.a, isScalarId) && isScalar(e.b, isScalarId));
    case 'tern':
      return isScalar(e.a, isScalarId) && isScalar(e.b, isScalarId);
    case 'call':
      return SCALAR_CALLS.has(e.name);
    case 'tuple':
      return false;
  }
}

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
 *    base is scalar and contains no non-simplifiable call (IEEE: `pow(x,2)` and `x*x`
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
          if (bNum !== undefined && bNum.v === 2 && isScalar(a, defaultScalarId) && !hasNonsimplifiableCall(a)) {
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

export interface FormulaCtx {
  /** Resolve a legacy identifier to a target formula. */
  bind(name: string): Expr | undefined;
  /** Report an unknown read or a formula that could not be lowered. */
  unknownId(name: string): void;
  /** Create one deterministic random sample for this occurrence. */
  random(): Expr;
}

const formulaNumber = (v: number): Expr => ({ k: 'num', v, text: fmt(v) });
const formulaId = (name: string): Expr => ({ k: 'id', name });
const formulaCall = (name: string, args: Expr[]): Expr => ({ k: 'call', name, args });

/** Bind legacy reads and convert boolean values used as numbers to 0/1. */
export function lowerFormula(e: Expr, ctx: FormulaCtx, asPredicate = false): Expr {
  const invalid = (name: string): Expr => {
    ctx.unknownId(name);
    return formulaNumber(0);
  };
  const boolean = (c: Expr): Expr =>
    asPredicate ? c : { k: 'tern', c, a: formulaNumber(1), b: formulaNumber(0) };
  const invalidTuple = () => invalid('tuple in scalar expression');
  switch (e.k) {
    case 'num':
      return Number.isFinite(e.v) ? e : invalid('non-finite number');
    case 'id': {
      const bound = ctx.bind(e.name);
      if (e.name === 'true' || e.name === 'false') {
        if (!asPredicate && (bound === undefined || (bound.k === 'id' && bound.name === e.name))) {
          return formulaNumber(e.name === 'true' ? 1 : 0);
        }
        return bound ?? e;
      }
      return bound ?? invalid(e.name);
    }
    case 'un': {
      if (e.e.k === 'tuple') return invalidTuple();
      const inner = lowerFormula(e.e, ctx, e.op === '!');
      if (e.op === '+') return inner;
      const source: Expr = { ...e, e: inner };
      return e.op === '!' ? boolean(source) : source;
    }
    case 'bin': {
      if (e.a.k === 'tuple' || e.b.k === 'tuple') return invalidTuple();
      const logical = LOGICAL_OPERATORS.has(e.op);
      const op = e.op === '&' ? '&&' : e.op === '|' ? '||' : e.op;
      const source: Expr = { k: 'bin', op, a: lowerFormula(e.a, ctx, logical), b: lowerFormula(e.b, ctx, logical) };
      return logical || COMPARISON_OPERATORS.has(op) ? boolean(source) : source;
    }
    case 'tern':
      if (e.c.k === 'tuple' || e.a.k === 'tuple' || e.b.k === 'tuple') return invalidTuple();
      return {
        k: 'tern',
        c: lowerFormula(e.c, ctx, true),
        a: lowerFormula(e.a, ctx, asPredicate),
        b: lowerFormula(e.b, ctx, asPredicate),
      };
    case 'call': {
      if (!CALL_ARITIES.get(e.name)?.includes(e.args.length)) return invalid(e.name + '()');
      if (e.name === 'random') return ctx.random();
      if (e.args.some((arg) => arg.k === 'tuple')) return invalidTuple();
      const args = e.args.map((arg) => lowerFormula(arg, ctx));
      if (e.name === 'log10') {
        return { k: 'bin', op: '/', a: formulaCall('log', args), b: formulaCall('log', [formulaNumber(10)]) };
      }
      if (e.name === 'toRadians' || e.name === 'toDegrees') {
        const factor = e.name === 'toRadians' ? 'DEG2RAD' : 'RAD2DEG';
        return { k: 'bin', op: '*', a: args[0]!, b: formulaId(factor) };
      }
      if (e.name === 'color' && args.length === 3) args.push(formulaNumber(1));
      const source = formulaCall(CALL_ALIASES.get(e.name) ?? e.name, args);
      return e.name === 'bool' ? boolean(source) : source;
    }
    case 'tuple':
      return invalidTuple();
  }
}

const FORMULA_PRECEDENCE = new Map([
  ['||', 1], ['&&', 2],
  ['==', 3], ['!=', 3],
  ['<', 4], ['>', 4], ['<=', 4], ['>=', 4],
  ['+', 5], ['-', 5],
  ['*', 6], ['/', 6], ['%', 6],
  ['^', 7],
]);
const UNARY_PRECEDENCE = 8;

/** Print a lowered formula with the grouping required by both target parsers. */
export function printFormula(e: Expr): string {
  function render(node: Expr, min = 0): string {
    let precedence: number;
    let source: string;
    switch (node.k) {
      case 'num':
        source = fmt(node.v);
        precedence = source.startsWith('-') ? UNARY_PRECEDENCE : Infinity;
        break;
      case 'id':
        return node.name;
      case 'call':
        return `${node.name}(${node.args.map((arg) => render(arg)).join(', ')})`;
      case 'tuple':
        throw new ExprParseError('tuple in target formula');
      case 'tern':
        precedence = 0;
        source = `${render(node.c, 1)} ? ${render(node.a)} : ${render(node.b)}`;
        break;
      case 'un': {
        precedence = UNARY_PRECEDENCE;
        const operand = render(node.e, precedence);
        // ParticleDrawing lexes adjacent minus signs as predecrement.
        source = node.op === '-' && operand.startsWith('-') ? `-(${operand})` : node.op + operand;
        break;
      }
      case 'bin': {
        precedence = FORMULA_PRECEDENCE.get(node.op)!;
        const power = node.op === '^';
        // The runtimes disagree about the relative precedence of unary and ^.
        // Group a unary base of ^ explicitly, as well as any ^ under unary.
        const unaryBase = node.a.k === 'un' || (node.a.k === 'num' && node.a.v < 0);
        const leftMin = power && unaryBase ? Infinity : precedence + Number(power);
        const rightMin = precedence + Number(!power);
        source = `${render(node.a, leftMin)} ${node.op} ${render(node.b, rightMin)}`;
        break;
      }
    }
    return precedence < min ? `(${source})` : source;
  }
  return render(e);
}

export function sameFormula(a: Expr, b: Expr): boolean {
  if (a === b) return true;
  switch (a.k) {
    case 'num':
      return b.k === 'num' && Object.is(a.v, b.v);
    case 'id':
      return b.k === 'id' && a.name === b.name;
    case 'un':
      return b.k === 'un' && a.op === b.op && sameFormula(a.e, b.e);
    case 'bin':
      return b.k === 'bin' && a.op === b.op && sameFormula(a.a, b.a) && sameFormula(a.b, b.b);
    case 'tern':
      return b.k === 'tern' && sameFormula(a.c, b.c) && sameFormula(a.a, b.a) && sameFormula(a.b, b.b);
    case 'call':
      return b.k === 'call' && a.name === b.name && a.args.length === b.args.length
        && a.args.every((arg, i) => sameFormula(arg, b.args[i]!));
    case 'tuple':
      return false;
  }
}

/** Compress exact two- or three-axis scalar norms without reassociating sums. */
export function optimizeNorms(e: Expr, isScalarId = defaultScalarId): Expr {
  function squaredBase(node: Expr): Expr | undefined {
    let base: Expr | undefined;
    if (node.k === 'bin') {
      if (node.op === '*' && sameFormula(node.a, node.b)) base = node.a;
      if (node.op === '^' && node.b.k === 'num' && node.b.v === 2) base = node.a;
    }
    if (node.k === 'call' && node.name === 'pow' && node.args.length === 2) {
      const [arg, exponent] = node.args;
      if (exponent?.k === 'num' && exponent.v === 2) base = arg;
    }
    return base && isScalar(base, isScalarId) && !hasNonsimplifiableCall(base) ? base : undefined;
  }

  function visit(node: Expr): Expr {
    switch (node.k) {
      case 'num':
      case 'id':
        return node;
      case 'un':
        return { ...node, e: visit(node.e) };
      case 'bin':
        return { ...node, a: visit(node.a), b: visit(node.b) };
      case 'tern':
        return { ...node, c: visit(node.c), a: visit(node.a), b: visit(node.b) };
      case 'tuple':
        return { ...node, items: node.items.map(visit) };
      case 'call': {
        const args = node.args.map(visit);
        const sum = args[0];
        if (node.name === 'sqrt' && args.length === 1 && sum?.k === 'bin' && sum.op === '+') {
          const terms = sum.a.k === 'bin' && sum.a.op === '+' ? [sum.a.a, sum.a.b, sum.b] : [sum.a, sum.b];
          const axes = terms.map(squaredBase);
          if (axes.every((axis) => axis !== undefined)) return formulaCall('hypot', axes);
        }
        return { ...node, args };
      }
    }
  }
  return visit(e);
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
