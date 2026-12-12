/**
 * Unit tests for the MOD expression language core (src/core/expr.ts):
 * lexer, parser, tuple flattening, constant evaluation, id collection and
 * the pdraw formula translator (spec §6).
 */
import { describe, expect, it } from 'vitest';
import {
  COLOR_FIELDS,
  ExprParseError,
  MOD_FIELDS,
  RECORD_ONLY_FIELDS,
  VELOCITY_FIELDS,
  collectIds,
  collectReadIds,
  evalConst,
  flattenValues,
  hasRandom,
  lexExpression,
  lowerFormula,
  normalizeTuples,
  optimizeNorms,
  parseExpression,
  printFormula,
  scanWriteReadOrder,
  simplifyExpr,
  type Expr,
  type FormulaCtx,
} from '../src/core/index.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Parse a single-expression source and return its expression node. */
function firstExpr(src: string): Expr {
  const prog = parseExpression(src);
  expect(prog.length).toBeGreaterThanOrEqual(1);
  const stmt = prog[0]!;
  if (stmt.k !== 'expr') throw new Error(`expected expr statement, got ${stmt.k}`);
  return stmt.e;
}

/** Translate a single expression with a permissive default context. */
function tr(src: string, ctx?: Partial<FormulaCtx>, asPredicate = false): { out: string; unknownSeen: string[] } {
  const unknownSeen: string[] = [];
  const full: FormulaCtx = {
    bind: (name) => ({ k: 'id', name: `binding.${name}` }),
    unknownId: (name) => {
      unknownSeen.push(name);
    },
    random: () => ({ k: 'id', name: 'RANDOM_TOKEN' }),
    ...ctx,
  };
  return { out: printFormula(lowerFormula(firstExpr(src), full, asPredicate)), unknownSeen };
}

/** Apply simplifyExpr to a single expression, then render it back to a string
 *  (identifier passthrough + fixed random token) so tests can assert on the
 *  simplified tree structurally. */
function sim(src: string): string {
  const ctx: FormulaCtx = {
    bind: (name) => ({ k: 'id', name }),
    unknownId: () => {},
    random: () => ({ k: 'call', name: 'rand', args: [{ k: 'id', name: 'SEED' }] }),
  };
  return printFormula(lowerFormula(simplifyExpr(firstExpr(src)), ctx));
}

const num = (text: string, v: number): Expr => ({ k: 'num', text, v });
const tuple = (...items: Expr[]): Expr => ({ k: 'tuple', items });

// ---------------------------------------------------------------------------
// lexer
// ---------------------------------------------------------------------------

describe('lexExpression', () => {
  it('lexes identifiers, operators and eof', () => {
    const toks = lexExpression('x = 1 + 2');
    expect(toks.map((t) => t.t)).toEqual(['id', 'op', 'num', 'op', 'num', 'eof']);
  });

  it('keeps hex literals as one numeric token (0x1F is not split)', () => {
    const toks = lexExpression('0x1F');
    expect(toks.map((t) => t.t)).toEqual(['num', 'eof']);
  });

  it('lexes exponent and leading-dot numerics as single tokens', () => {
    expect(lexExpression('1e-3').map((t) => t.t)).toEqual(['num', 'eof']);
    expect(lexExpression('.5').map((t) => t.t)).toEqual(['num', 'eof']);
    expect(lexExpression('1.5e2').map((t) => t.t)).toEqual(['num', 'eof']);
  });

  it('prefers long operators over short ones', () => {
    const toks = lexExpression('a<=b&&c||d');
    const ops = toks.filter((t) => t.t === 'op').map((t) => t.v);
    expect(ops).toEqual(['<=', '&&', '||']);
  });

  it('lexes single-character & and | as logical operators (v1.3.5)', () => {
    // MOD culs keep cb syntax accepts single `&`/`|` as logical and/or —
    // e.g. the sombrero ripple predicate `(…<0.05)&(sqrt(…)<8)`. Before
    // v1.3.5 the fallback operator class dropped bare & / | silently.
    const toks = lexExpression('a&b|c');
    expect(toks.map((t) => t.t)).toEqual(['id', 'op', 'id', 'op', 'id', 'eof']);
    expect(toks.map((t) => t.v)).toContain('&');
    expect(toks.map((t) => t.v)).toContain('|');
    // && / || still lex as single tokens, and mixed usage stays unambiguous.
    expect(lexExpression('a&&b').filter((t) => t.t === 'op').map((t) => t.v)).toEqual(['&&']);
    expect(parseExpression('a&b').length).toBe(1); // parses, no lexer drop
  });

  it('lexes ^ as an operator token (power, sticky-regex safe)', () => {
    const toks = lexExpression('2^3');
    expect(toks.map((t) => t.t)).toEqual(['num', 'op', 'num', 'eof']);
    expect(toks[1]!.v).toBe('^');
  });
});

// ---------------------------------------------------------------------------
// parser
// ---------------------------------------------------------------------------

describe('parseExpression', () => {
  it('parses a bare expression statement', () => {
    const prog = parseExpression('sin(t) + 1');
    expect(prog.length).toBe(1);
    expect(prog[0]!.k).toBe('expr');
  });

  it('reads a parenthesized expression before a tuple assignment', () => {
    const [expression, assignment] = parseExpression('(x+1,2*y); (vx,vy)=(1,2)');
    expect(expression).toMatchObject({
      k: 'expr', e: { k: 'tuple', items: [{ k: 'bin', op: '+' }, { k: 'bin', op: '*' }] },
    });
    expect(assignment).toMatchObject({ k: 'assign', targets: ['vx', 'vy'] });
  });

  it('parses assignment with a single target and value', () => {
    const prog = parseExpression('x = 1');
    expect(prog.length).toBe(1);
    const stmt = prog[0]!;
    expect(stmt.k).toBe('assign');
    if (stmt.k === 'assign') {
      expect(stmt.targets).toEqual(['x']);
      expect(stmt.values.length).toBe(1);
      expect(stmt.values[0]!.k).toBe('num');
    }
  });

  it('parses multiple ;-separated assignments', () => {
    const prog = parseExpression('x = 1; z = 2; alpha = 0.5');
    expect(prog.map((s) => s.k)).toEqual(['assign', 'assign', 'assign']);
  });

  it('parses comma target lists (a, b = 1, 2)', () => {
    const prog = parseExpression('a, b = 1, 2');
    const stmt = prog[0]!;
    expect(stmt.k).toBe('assign');
    if (stmt.k === 'assign') {
      expect(stmt.targets).toEqual(['a', 'b']);
      expect(stmt.values.length).toBe(2);
    }
  });

  it('keeps parenthesized tuple literals as tuple nodes', () => {
    const prog = parseExpression('x = (1, 2, 3)');
    const stmt = prog[0]!;
    expect(stmt.k).toBe('assign');
    if (stmt.k === 'assign') {
      expect(stmt.values[0]!.k).toBe('tuple');
    }
  });

  it('normalizes numeric literals to decimal text (hex/float source forms collapse)', () => {
    const e = firstExpr('0x1F');
    expect(e.k).toBe('num');
    if (e.k === 'num') {
      // the lexer stores String(Number(...)) as the token text (expr.ts lexer),
      // so the num node's source text is the normalized decimal form.
      expect(e.text).toBe('31');
      expect(e.v).toBe(31);
    }
  });

  it('throws ExprParseError on trailing assignment operator', () => {
    expect(() => parseExpression('x =')).toThrow(ExprParseError);
  });

  it('throws ExprParseError on empty value slot ("x=;z=")', () => {
    expect(() => parseExpression('x = ; z =')).toThrow(ExprParseError);
    expect(() => parseExpression('x = ; z =')).toThrow(/;/);
  });

  it('throws ExprParseError on dangling binary operator', () => {
    expect(() => parseExpression('x = 1 +')).toThrow(ExprParseError);
  });
});

// ---------------------------------------------------------------------------
// normalizeTuples / flattenValues
// ---------------------------------------------------------------------------

describe('normalizeTuples', () => {
  it('normalizes members but keeps tuple nesting (no deep flattening)', () => {
    const nested = tuple(tuple(num('1', 1), num('2', 2)), num('3', 3));
    const out = normalizeTuples(nested);
    expect(out.k).toBe('tuple');
    if (out.k === 'tuple') {
      // normalizeTuples recurses into members but does not splice nested
      // tuples; flattening only happens in flattenValues / callers.
      expect(out.items).toHaveLength(2);
      expect(out.items[0]?.k).toBe('tuple');
      expect(out.items[1]?.k).toBe('num');
    }
  });

  it('leaves non-tuple expressions untouched', () => {
    const n = num('1', 1);
    expect(normalizeTuples(n)).toEqual(n);
  });
});

describe('flattenValues', () => {
  it('passes arity-matched values through without notes', () => {
    const res = flattenValues([tuple(num('1', 1), num('2', 2))], 2);
    expect(res.values).toHaveLength(2);
    expect(res.notes).toEqual([]);
  });

  it('broadcasts a scalar to N targets with the exact note', () => {
    const res = flattenValues([num('1', 1)], 3);
    expect(res.values).toHaveLength(3);
    expect(res.notes).toEqual(['scalar broadcast to 3 targets']);
  });

  it('reports tuple arity mismatch and pairs min(flat, targets)', () => {
    const res = flattenValues([tuple(num('1', 1), num('2', 2), num('3', 3))], 2);
    expect(res.values).toHaveLength(2);
    expect(res.notes).toEqual(['tuple arity mismatch (3 values vs 2 targets), paired 2']);
  });

  it('zero-pads a too-short tuple up to the target count', () => {
    // a 1-element tuple broadcasts (see above); a 2-element tuple against
    // 3 targets takes the mismatch path and zero-pads.
    const res = flattenValues([tuple(num('1', 1), num('2', 2))], 3);
    expect(res.values).toHaveLength(3);
    expect(res.notes).toEqual(['tuple arity mismatch (2 values vs 3 targets), paired 2']);
    const last = res.values[2];
    expect(last?.k).toBe('num');
    if (last?.k === 'num') expect(last.v).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// evalConst (iron law C: static-first extraction)
// ---------------------------------------------------------------------------

describe('evalConst', () => {
  it('evaluates constant arithmetic with correct precedence', () => {
    expect(evalConst(firstExpr('2 + 3 * 4'), new Map())).toBe(14);
    expect(evalConst(firstExpr('(2 + 3) * 4'), new Map())).toBe(20);
    expect(evalConst(firstExpr('2 ^ 10'), new Map())).toBe(1024);
    expect(evalConst(firstExpr('-5 + abs(-3)'), new Map())).toBe(-2);
    expect(evalConst(firstExpr('sqrt(16)'), new Map())).toBe(4);
    expect(evalConst(firstExpr('cos(0)'), new Map())).toBe(1);
    expect(evalConst(firstExpr('min(2, 3)'), new Map())).toBe(2);
  });

  it('evaluates comparisons and logical operators to 0/1', () => {
    expect(evalConst(firstExpr('3 > 2'), new Map())).toBe(1);
    expect(evalConst(firstExpr('1 && 0'), new Map())).toBe(0);
    expect(evalConst(firstExpr('1 || 0'), new Map())).toBe(1);
  });

  it('returns null for unknown identifiers with an empty environment', () => {
    expect(evalConst(firstExpr('x + 1'), new Map())).toBeNull();
  });

  it('resolves identifiers from the provided environment', () => {
    const env = new Map<string, number>([['x', 3]]);
    expect(evalConst(firstExpr('x + 1'), env)).toBe(4);
  });

  it('returns null for random() (not constant)', () => {
    expect(evalConst(firstExpr('random()'), new Map())).toBeNull();
  });

  it('folds finite expressions with valid arity and short-circuits logical operators', () => {
    const evaluate = (src: string) => evalConst(firstExpr(src), new Map());
    expect(evaluate('sin(1, 2)')).toBeNull();
    expect(evaluate('min()')).toBeNull();
    expect(evaluate('constructor(1)')).toBeNull();
    expect(evaluate('1 / 0')).toBeNull();
    expect(evaluate('sqrt(-1)')).toBeNull();
    expect(evaluate('1e308 * 1e308')).toBeNull();
    expect(evaluate('0 && sqrt(-1)')).toBe(0);
    expect(evaluate('2 || random()')).toBe(1);
    expect(evaluate('-5 % 3')).toBe(-2);
    expect(evaluate('mod(-5, 3)')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// hasRandom / collectIds
// ---------------------------------------------------------------------------

describe('hasRandom', () => {
  it('detects random() anywhere in the tree', () => {
    expect(hasRandom(firstExpr('2 + random() * 3'))).toBe(true);
    expect(hasRandom(firstExpr('sin(t) + 1'))).toBe(false);
  });
});

describe('collectIds', () => {
  it('collects every identifier reference into the out set', () => {
    const out = new Set<string>();
    collectIds(firstExpr('x + y * z'), out);
    expect(out.has('x')).toBe(true);
    expect(out.has('y')).toBe(true);
    expect(out.has('z')).toBe(true);
    expect(out.size).toBe(3);
  });

  it('collects no ids for pure numeric expressions', () => {
    const out = new Set<string>();
    collectIds(firstExpr('1 + 2 * 3'), out);
    expect(out.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// field catalogs
// ---------------------------------------------------------------------------

describe('field catalogs (spec §6.2)', () => {
  it('MOD_FIELDS covers position, velocity, timing, scalar and color fields', () => {
    for (const f of ['x', 'y', 'z', 'vx', 'vy', 'vz', 't', 'age', 'life', 's1', 's2', 'dis', 'ddis', 'ds1', 'ds2', 'dx', 'dy', 'dz', 'cx', 'cy', 'cz', 'cr', 'cg', 'cb', 'alpha', 'destroy']) {
      expect(MOD_FIELDS.has(f)).toBe(true);
    }
    expect(MOD_FIELDS.has('nope')).toBe(false);
  });

  it('VELOCITY_FIELDS is exactly vx, vy, vz', () => {
    expect([...VELOCITY_FIELDS].sort()).toEqual(['vx', 'vy', 'vz']);
  });

  it('COLOR_FIELDS is exactly cr, cg, cb, alpha', () => {
    expect([...COLOR_FIELDS].sort()).toEqual(['alpha', 'cb', 'cg', 'cr']);
  });

  it('RECORD_ONLY_FIELDS includes recorded fields but not velocity', () => {
    expect(RECORD_ONLY_FIELDS.has('dis')).toBe(true);
    expect(RECORD_ONLY_FIELDS.has('x')).toBe(true);
    expect(RECORD_ONLY_FIELDS.has('life')).toBe(true);
    expect(RECORD_ONLY_FIELDS.has('vx')).toBe(false);
    expect(RECORD_ONLY_FIELDS.has('cr')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// lowerFormula / printFormula (spec §6.3 / §9)
// ---------------------------------------------------------------------------

describe('lowerFormula / printFormula', () => {
  it('emits decimal-normalized numeric literals', () => {
    expect(tr('0.50').out).toBe('0.5');
    expect(tr('1e3').out).toBe('1000');
    expect(tr('0x1F').out).toBe('31');
    expect(() => parseExpression('1e309')).toThrow(/out of range/);
  });

  it('maps bound ids to the binding and reports unknown ids', () => {
    expect(tr('t').out).toBe('binding.t');
    // an unbound id falls back to the compile-time constant 0 and is reported
    const { out, unknownSeen } = tr('q7', { bind: () => undefined });
    expect(out).toBe('0'); // v1.3 §8: no verbatim fallback (validator would hard-fail)
    expect(unknownSeen).toEqual(['q7']);
  });

  it('preserves unary operators and lowers unary plus', () => {
    expect(tr('!x').out).toBe('!binding.x ? 1 : 0');
    expect(tr('!x', undefined, true).out).toBe('!binding.x');
    expect(tr('-x').out).toBe('-binding.x');
    expect(tr('+x').out).toBe('binding.x');
  });

  it('emits ^ and converts logical values to numbers', () => {
    expect(tr('2 ^ 3').out).toBe('2 ^ 3');
    expect(tr('1 || 2').out).toBe('1 || 2 ? 1 : 0');
    expect(tr('1 && 2').out).toBe('1 && 2 ? 1 : 0');
    // v1.3.5: single & / | ARE lexer operators (cb-syntax predicates like
    // `(r<8)&(y<0.05)` use them); translate to the canonical && / || forms.
    expect(tr('1 | 2', undefined, true).out).toBe('1 || 2');
    expect(tr('1 & 2', undefined, true).out).toBe('1 && 2');
    expect(tr('(x > 1) + 2').out).toBe('(binding.x > 1 ? 1 : 0) + 2');
  });

  it('respects precedence when parenthesizing', () => {
    expect(tr('1 + 2 * 3').out).toBe('1 + 2 * 3');
    expect(tr('(1 + 2) * 3').out).toBe('(1 + 2) * 3');
  });

  it('prints a ternary without redundant parentheses', () => {
    expect(tr('t > 0 ? 1 : 2').out).toBe('binding.t > 0 ? 1 : 2');
  });

  it('routes random() through the ctx.random hook', () => {
    expect(tr('random()').out).toBe('RANDOM_TOKEN');
  });

  it('passes known math calls through without diagnostics', () => {
    const { out, unknownSeen } = tr('sin(t) + sqrt(2)');
    expect(out).toBe('sin(binding.t) + sqrt(2)');
    expect(unknownSeen).toEqual([]);
  });

  it('replaces unknown function calls with zero and reports name()', () => {
    const { out, unknownSeen } = tr('weird(1, 2)');
    expect(out).toBe('0');
    expect(unknownSeen).toEqual(['weird()']);
  });

  it('diagnoses invalid arity before translating unused arguments', () => {
    expect(tr('sin(1, random())')).toEqual({ out: '0', unknownSeen: ['sin()'] });
    expect(tr('random(bad)', { bind: () => undefined })).toEqual({ out: '0', unknownSeen: ['random()'] });
    expect(tr('rand()')).toEqual({ out: '0', unknownSeen: ['rand()'] });
    expect(tr('min(1, 2, 3)')).toEqual({ out: '0', unknownSeen: ['min()'] });
  });

  it('lowers scalar legacy math aliases to shared target functions', () => {
    expect(tr('log10(t)').out).toBe('log(binding.t) / log(10)');
    expect(tr('trunc(t)').out).toBe('int(binding.t)');
    expect(tr('signum(t)').out).toBe('sign(binding.t)');
    expect(tr('toDegrees(t)').out).toBe('binding.t * RAD2DEG');
    expect(tr('toRadians(t)').out).toBe('binding.t * DEG2RAD');
    expect(tr('mix(2, 3, 4)').out).toBe('ease_linear(2, 3, 4)');
    expect(tr('rgb(1, 0, 0)').out).toBe('vec3(1, 0, 0)');
    expect(tr('color(1, 0, 0)').out).toBe('color(1, 0, 0, 1)');
  });

  it('passes geometry and color calls at supported arities', () => {
    for (const source of ['hypot(1, 2)', 'hypot(1, 2, 3)', 'polar(2, 3)', 'polar(2, 3, 4)',
      'spherical(2, 3, 4)', 'distance(vec2(1, 2), vec2(3, 4))', 'hsv(1, 0, 1)']) {
      expect(tr(source)).toEqual({ out: source, unknownSeen: [] });
    }
    expect(tr('hypot(1)')).toEqual({ out: '0', unknownSeen: ['hypot()'] });
  });

  it('reports incompatible tuples in scalar positions', () => {
    const invalid = { out: '0', unknownSeen: ['tuple in scalar expression'] };
    expect(tr('t ? (1, 2) : (3, 4)')).toEqual(invalid);
    expect(tr('cos((1, 2))')).toEqual(invalid);
    expect(tr('(1, 2) > 3')).toEqual(invalid);
    const stmt = parseExpression('x,y=cos((1,2)),3')[0]!;
    if (stmt.k !== 'assign') throw new Error('expected assignment');
    expect(flattenValues(stmt.values, stmt.targets.length).values).toEqual(stmt.values);
  });
});

describe('printFormula grouping', () => {
  it.each([
    ['1 - (2 - 3)', '1 - (2 - 3)'],
    ['1 / (2 * 3)', '1 / (2 * 3)'],
    ['1 + (2 + 3)', '1 + (2 + 3)'],
    ['(1 ^ 2) ^ 3', '(1 ^ 2) ^ 3'],
    ['1 ^ (2 ^ 3)', '1 ^ 2 ^ 3'],
    ['-2^3', '-(2 ^ 3)'],
    ['(-2)^3', '(-2) ^ 3'],
    ['2^-3', '2 ^ -3'],
    ['2^-3^4', '2 ^ -(3 ^ 4)'],
    ['-(-2)', '-(-2)'],
    ['(true ? true : false) ? 2 : 3', '(true ? true : false) ? 2 : 3'],
    ['true ? (false ? 1 : 2) : (false ? 3 : 4)', 'true ? false ? 1 : 2 : false ? 3 : 4'],
  ])('prints %s as %s', (source, expected) => {
    expect(printFormula(firstExpr(source))).toBe(expected);
  });
});

describe('optimizeNorms', () => {
  it('matches squared scalar bases in two- and three-axis sums, bottom-up', () => {
    expect(printFormula(optimizeNorms(firstExpr('sqrt(x*x + y^2)')))).toBe('hypot(x, y)');
    expect(printFormula(optimizeNorms(firstExpr('sqrt(x*x + pow(y, 2) + sqrt(u*u + v*v)^2)'))))
      .toBe('hypot(x, y, hypot(u, v))');
  });

  it.each([
    'sqrt(x*x + (y*y + z*z))',
    'sqrt(x*x + y*y + z*z + u*u)',
    'sqrt(x*y + z*z)',
    'sqrt(pow(random(), 2) + y*y)',
    'sqrt(rand(x)*rand(x) + y*y)',
    'sqrt(pos*pos + y*y)',
    'sqrt(vec2(x, y)^2 + y*y)',
  ])('keeps %s', (source) => {
    const expr = firstExpr(source);
    expect(optimizeNorms(expr)).toEqual(expr);
  });

  it('requires the caller to confirm the shape of identifier bases when given a shape check', () => {
    const expr = firstExpr('sqrt(x*x + y*y)');
    expect(optimizeNorms(expr, (name) => name === 'y')).toEqual(expr);
  });
});

// ---------------------------------------------------------------------------
// simplifyExpr (value-preserving algebraic simplification; spec §9, benchmark
// §1 strength reduction). Iron law: every `^2` reduces to `(base*base)` in
// BOTH modes, and a nondeterministic base is NEVER duplicated (rand(a)^2 !=
// rand(a)*rand(b) — unique salts).
// ---------------------------------------------------------------------------

describe('simplifyExpr', () => {
  it('folds additive identities (0+e, e+0, e-0)', () => {
    expect(sim('0 + x')).toBe('x');
    expect(sim('x + 0')).toBe('x');
    expect(sim('x - 0')).toBe('x');
  });

  it('rewrites 0-e to a negation (-e)', () => {
    expect(sim('0 - x')).toBe('-x');
  });

  it('folds multiplicative identities (1*e, e*1)', () => {
    expect(sim('1 * x')).toBe('x');
    expect(sim('x * 1')).toBe('x');
  });

  it('folds e/1 to e', () => {
    expect(sim('x / 1')).toBe('x');
  });

  it('drops unary + but keeps unary -', () => {
    expect(sim('+x')).toBe('x');
    expect(sim('-x')).toBe('-x');
  });

  it('reduces ^2 to (base*base) for expression and deterministic-call bases', () => {
    expect(sim('x^2')).toBe('x * x');
    expect(sim('(x+y)^2')).toBe('(x + y) * (x + y)');
    // Deterministic calls are safe to square as a product (IEEE pow(x,2)==x*x).
    expect(sim('sin(x)^2')).toBe('sin(x) * sin(x)');
  });

  it('keeps ^2 when the base holds a nondeterministic call', () => {
    // random() has a unique salt per call: rand(a)^2 != rand(a)*rand(b). The
    // hasNonsimplifiableCall guard must refuse the reduction.
    expect(sim('random()^2')).toBe('rand(SEED) ^ 2');
  });

  it('leaves non-2 exponents untouched', () => {
    expect(sim('x^3')).toBe('x ^ 3');
    expect(sim('x^0.5')).toBe('x ^ 0.5');
  });

  it('folds 0*e to 0 only when e is zero-safe (no call, / or ^ inside)', () => {
    expect(sim('0 * x')).toBe('0');
    expect(sim('x * 0')).toBe('0');
    // Calls can be non-finite per isZeroSafe; 0*e is not guaranteed -> keep.
    expect(sim('0 * random()')).toBe('0 * rand(SEED)');
    expect(sim('0 * (x^3)')).toBe('0 * x ^ 3');
    expect(sim('0 * (x % 0)')).toBe('0 * (x % 0)');
    expect(sim('0 * (x * 1e308)')).toBe('0 * (x * 1e+308)');
  });

  it('simplifies bottom-up (inner identity folds before the outer ^2)', () => {
    // (x+0)^2 -> x^2 -> (x*x)
    expect(sim('(x+0)^2')).toBe('x * x');
  });

  it('does not constant-fold plain arithmetic (literals preserved verbatim)', () => {
    // 2^2 -> (2*2) (the ^=2 rule), but 2*3 stays 2*3 (no numeric folding).
    expect(sim('2^2')).toBe('2 * 2');
    expect(sim('2 * 3')).toBe('2 * 3');
  });
});

// ---------------------------------------------------------------------------
// collectReadIds + scanWriteReadOrder (Bug 2 pre-bind detection; benchmarks
// §6). read-only id collection (call names excluded) and first-write /
// first-read statement indices. Assignment targets contribute to firstWrite
// ONLY — a pure-write target must stay out of everRead so dead-state
// elimination can prune it (counting targets as reads would make every
// target "read" itself at its own write index and defeat the pre-bind test).
// ---------------------------------------------------------------------------

describe('collectReadIds', () => {
  it('collects identifier reads but never call names', () => {
    const out = new Set<string>();
    collectReadIds(firstExpr('sin(x) + y * 2'), out);
    expect([...out].sort()).toEqual(['x', 'y']);
  });

  it('recurses through unary, binary, ternary, call args and tuples', () => {
    const out = new Set<string>();
    collectReadIds(firstExpr('-a + (b > c ? d : e) + max(f, g) + (h, i)'), out);
    expect([...out].sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
  });

  it('collects nothing from pure literals', () => {
    const out = new Set<string>();
    collectReadIds(firstExpr('1.5 + 2'), out);
    expect(out.size).toBe(0);
  });
});

describe('scanWriteReadOrder', () => {
  it('records first-write and first-read statement indices per name', () => {
    // stmt0: q = x * i   -> writes q, reads x,i
    // stmt1: i = 0.1     -> writes i; i already read at stmt0
    const scan = scanWriteReadOrder(parseExpression('q = x * i; i = 0.1'));
    expect(scan.firstWrite.get('q')).toBe(0);
    expect(scan.firstWrite.get('i')).toBe(1);
    expect(scan.firstRead.get('i')).toBe(0);
    expect(scan.firstRead.has('q')).toBe(false);
    expect(scan.everRead.has('i')).toBe(true);
    expect(scan.everRead.has('q')).toBe(false);
  });

  it('a pure-write target is not in everRead (DCE-prunable)', () => {
    const scan = scanWriteReadOrder(parseExpression('dead = 5'));
    expect(scan.firstWrite.get('dead')).toBe(0);
    expect(scan.firstRead.has('dead')).toBe(false);
    expect(scan.everRead.has('dead')).toBe(false);
  });

  it('read-after-write yields firstRead > firstWrite (not pre-bound)', () => {
    const scan = scanWriteReadOrder(parseExpression('k = 3; v = k * 2'));
    expect(scan.firstWrite.get('k')).toBe(0);
    expect(scan.firstRead.get('k')).toBe(1);
    expect(scan.everRead.has('k')).toBe(true);
  });

  it('tuple targets each record their own first write', () => {
    const scan = scanWriteReadOrder(parseExpression('(vx,vy,vz) = (x*i, y*i, z*i)'));
    expect(scan.firstWrite.get('vx')).toBe(0);
    expect(scan.firstWrite.get('vy')).toBe(0);
    expect(scan.firstWrite.get('vz')).toBe(0);
    expect(scan.firstRead.get('i')).toBe(0); // i read before its (absent) write
  });

  it('a null program scans to empty maps', () => {
    const scan = scanWriteReadOrder(null);
    expect(scan.firstWrite.size).toBe(0);
    expect(scan.firstRead.size).toBe(0);
    expect(scan.everRead.size).toBe(0);
  });
});
