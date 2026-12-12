/** Lower parsed legacy commands to native ParticleDrawing recipes and composition. */

import { DIAG, type Diagnostic } from './diagnostics.js';
import { fmt } from './format.js';
import {
  COLOR_FIELDS,
  MOD_FIELDS,
  RECORD_ONLY_FIELDS,
  VELOCITY_FIELDS,
  collectIds,
  collectReadIds,
  evalConst,
  ExprParseError,
  flattenValues,
  isScalar,
  lowerFormula,
  optimizeNorms,
  parseExpression,
  printFormula,
  sameFormula,
  scanWriteReadOrder,
  simplifyExpr,
  type Expr,
  type FormulaCtx,
  type Program,
} from './expr.js';
import type { ConditionalUnit, NormalUnit, ParsedUnit, ParameterUnit, SpawnCommon } from './commands.js';
import { extractCommon, mapChildren, walkFormula, type Definition, type FormulaUse, type Phase } from './formula-optimization.js';
import { finiteSurface } from './surface-bounds.js';

const MAX_RATE = 1_048_576;
const MAX_SAMPLES = 2_147_483_647;
const MAX_LIFE = 1_000_000;
const MAX_FORMULA_LENGTH = 2048;
const AXES = ['x', 'y', 'z'] as const;
const CHANNELS = new Map([['cr', 'r'], ['cg', 'g'], ['cb', 'b'], ['alpha', 'a']]);
const ZERO: [number, number, number] = [0, 0, 0];
const WHITE: [number, number, number, number] = [1, 1, 1, 1];
const CARTESIAN = new Set<string>(AXES);
const POLAR = new Set(['dis', 's1', 's2']);
const num = (v: number): Expr => ({ k: 'num', text: fmt(v), v });
const id = (name: string): Expr => ({ k: 'id', name });
const call = (name: string, ...args: Expr[]): Expr => ({ k: 'call', name, args });
const bin = (op: string, a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const zero = num(0);
const isZero = (expr: Expr) => expr.k === 'num' && expr.v === 0;
const SAMPLE_ALIASES = new Map(Object.entries({
  i: 'sample.index', n: 'sample.count', u: 'sample.u', dt: 'time.deltaTicks', time: 'time.ms',
  progress: 'particle.progress', pos: 'pos', color: 'color', initial: 'initial.pos',
}).map(([legacy, target]) => [legacy, id(target)]));
const MATH_CONSTANTS = new Map([
  ['PI', Math.PI], ['E', Math.E], ['TAU', 2 * Math.PI], ['HALF_PI', Math.PI / 2],
  ['QUARTER_PI', Math.PI / 4], ['DEG2RAD', Math.PI / 180], ['RAD2DEG', 180 / Math.PI],
]);
const CONSTANTS = new Set([...MATH_CONSTANTS.keys(), 'true', 'false']);
const age = id('particle.ageTicks');
const moving = bin('>', age, zero);
const motionTick = bin('-', age, num(1));
type Formulas = Map<string, Expr>;

function isScalarInput(name: string): boolean {
  return name.startsWith('cb_state_') || name === 'cb_motion_time' ||
    MATH_CONSTANTS.has(name) ||
    /^(?:pos|initial\.pos|sample\.pos|velocity)\.[xyz]$/.test(name) ||
    /^sample\.(?:index|u|count)$|^particle\.(?:ageTicks|lifeTicks|progress)$|^time\.(?:ms|deltaTicks)$|^color\.[rgba]$/.test(name);
}

export interface EmitOptions {
  seed: number;
  /** Maximum births per tick and maximum size of an instantaneous count/range burst. */
  maxEmissionRate: number;
  /** Maximum total for a tick-parameter stream. */
  maxTick: number;
  maxLife: number;
  mode?: 'faithful' | 'optimized';
}

export const DEFAULT_EMIT_OPTIONS: EmitOptions = {
  seed: 20240613,
  maxEmissionRate: MAX_RATE,
  maxTick: MAX_SAMPLES,
  maxLife: MAX_LIFE,
  mode: 'faithful',
};

export interface RandomState {
  occ: number;
}

export function makeRandomState(): RandomState {
  return { occ: 0 };
}

export interface UnitEmit {
  lines: string[];
  commands: number;
}

class DiagOnce extends Set<string> {}

function report(diags: Diagnostic[], line: number, code: string, message: string, severity: Diagnostic['severity'] = 'warning'): void {
  diags.push({ line, code, message, severity });
}

export function particleRef(idRaw: string, line: number, diags: Diagnostic[], once: DiagOnce): string {
  const id = idRaw.trim().toLowerCase();
  if (/^[a-z0-9_.-]+$/.test(id)) return `particle:minecraft:${id}`;
  const namespaced = /^([a-z0-9_.-]+):[a-z0-9_./-]+$/.exec(id);
  if (namespaced) {
    if (namespaced[1] !== 'minecraft' && !once.has(DIAG.PID)) {
      once.add(DIAG.PID);
      report(diags, line, DIAG.PID, `non-minecraft particle namespace '${namespaced[1]}' passed through (texture existence not verified)`);
    }
    return `particle:${id}`;
  }
  if (!once.has(DIAG.TEXTURE)) {
    once.add(DIAG.TEXTURE);
    report(diags, line, DIAG.TEXTURE, `particle id '${idRaw.trim()}' is not a valid pdraw texture reference; using builtin soft_dot fallback`);
  }
  return 'particledrawing:builtin/soft_dot';
}

class Lowering {
  plan?: CommandPlan;
  readonly lets = new Map<string, Definition>();
  readonly once = new DiagOnce();
  private version = 0;
  private readonly scalarLets = new Set<string>();
  readonly scalarInput = (name: string) => isScalarInput(name) || this.scalarLets.has(name);

  constructor(
    readonly line: number,
    readonly diags: Diagnostic[],
    readonly options: EmitOptions,
    readonly random: RandomState,
  ) {}

  note(code: string, message: string, severity: Diagnostic['severity'] = 'warning', key = code): void {
    if (this.once.has(key)) return;
    this.once.add(key);
    report(this.diags, this.line, code, message, severity);
  }

  formula(expr: Expr, reads: ReadonlyMap<string, Expr>, motion = false, predicate = false): Expr {
    const ctx: FormulaCtx = {
      bind: (name) => reads.get(name) ?? SAMPLE_ALIASES.get(name) ?? (CONSTANTS.has(name) ? id(name) : undefined),
      unknownId: (name) => this.note(
        DIAG.UNKNOWN_ID,
        `unknown ${name.endsWith('()') ? 'function' : 'identifier'} '${name}' has no binding in target scope; emitted as 0`,
        'warning',
        `${DIAG.UNKNOWN_ID}|${name}`,
      ),
      random: () => {
        const use = ++this.random.occ;
        if (use === 1) this.note(DIAG.RANDOM, 'random() usage seeded deterministically (once per file)', 'info');
        const seed = bin('+', bin('*', id('sample.index'), num(7919)), num(this.options.seed + use));
        return call('rand', motion ? bin('+', seed, bin('*', motionTick, num(65537))) : seed);
      },
    };
    return this.optimize(lowerFormula(simplifyExpr(expr), ctx, predicate));
  }

  optimize(expr: Expr): Expr {
    if (this.options.mode !== 'optimized') return expr;
    return optimizeNorms(foldArithmetic(expr), this.scalarInput);
  }

  /** Materialize definitions read by later statements. Unused definitions are discarded at emission. */
  bind(target: string, rhs: Expr, motion = false): Expr {
    if (rhs.k === 'num' || rhs.k === 'id' && rhs.name.startsWith('cb_')) return rhs;
    const name = `cb_tmp_${target.slice(0, 32)}_${++this.version}`;
    this.lets.set(name, { name, expr: rhs, phase: motion ? 'motion' : 'birth' });
    if (isScalar(rhs, this.scalarInput)) this.scalarLets.add(name);
    return id(name);
  }

  assignment(
    stmt: Extract<Program[number], { k: 'assign' }>,
    reads: ReadonlyMap<string, Expr>,
    motion = false,
  ): Expr[] {
    return this.assignmentValues(stmt).map((expr) => this.formula(expr, reads, motion));
  }

  assignmentValues(stmt: Extract<Program[number], { k: 'assign' }>): Expr[] {
    const { values, notes } = flattenValues(stmt.values, stmt.targets.length);
    for (const note of notes) {
      if (note.startsWith('tuple arity mismatch')) this.note(DIAG.TUPLE_ARITY, note);
      else this.note(DIAG.BROADCAST, note, 'info');
    }
    return values;
  }

  texture(unit: SpawnCommon): string {
    return particleRef(unit.particle, this.line, this.diags, this.once);
  }

  lifetime(age: number | undefined): number | undefined {
    if (age === undefined || age === 0) {
      this.note(DIAG.AGE0, 'age omitted or 0; ParticleDrawing default lifetime used');
      return undefined;
    }
    if (age < 0) return -1;
    const life = Math.min(age, MAX_LIFE, this.options.maxLife);
    if (life < age) this.note(DIAG.LIFECLAMP, `life ${age} exceeds the limit; using ${life} ticks`);
    return life;
  }
}

function liveDefinitions(roots: Iterable<Expr>, definitions: ReadonlyMap<string, Expr>): Set<string> {
  if (!definitions.size) return new Set();
  const pending = [...roots];
  const live = new Set<string>();
  while (pending.length > 0) {
    for (const expr of walkFormula(pending.pop()!)) {
      if (expr.k !== 'id' || live.has(expr.name)) continue;
      const value = definitions.get(expr.name);
      if (value === undefined) continue;
      live.add(expr.name);
      pending.push(value);
    }
  }
  return live;
}

function definitionValues(definitions: Iterable<Definition>): Formulas {
  return new Map([...definitions].map(({ name, expr }) => [name, expr]));
}

// Only fold arithmetic with identical double semantics in both targets. A
// negative zero would be lost by fmt(), and can affect atan2 and division.
function foldArithmetic(expr: Expr): Expr {
  if (expr.k === 'id' || expr.k === 'num') return expr;
  const e = mapChildren(expr, foldArithmetic);
  if (e.k === 'un' && e.op === '-' && e.e.k === 'num' && e.e.v !== 0) return num(-e.e.v);
  if (e.k !== 'bin' || e.a.k !== 'num' || e.b.k !== 'num') return e;
  const a = e.a.v, b = e.b.v;
  const value = e.op === '+' ? a + b : e.op === '-' ? a - b : e.op === '*' ? a * b : e.op === '/' ? a / b : NaN;
  return Number.isFinite(value) && !Object.is(value, -0) ? num(value) : e;
}

/** Inline single-use aliases and short scalar arithmetic after sharing. Never
 * duplicate a computation or turn a chain of assignments into a deep tree. */
function inlineShortLets(defs: Definition[], roots: FormulaUse[]): Definition[] {
  if (!defs.length) return defs;
  const candidates: Formulas = new Map();
  const leaf = (e: Expr) => e.k === 'num' || e.k === 'id';
  for (const { name, expr } of defs) {
    if (leaf(expr) || (expr.k === 'bin' && ['+', '-', '*'].includes(expr.op) && leaf(expr.a) && leaf(expr.b))) {
      candidates.set(name, expr);
    }
  }
  if (!candidates.size) return defs;
  // Keep intermediates used in other definitions. This also bounds expansion.
  for (const { expr } of defs) {
    for (const node of walkFormula(expr)) if (node.k === 'id') candidates.delete(node.name);
  }
  const used = new Set<string>();
  for (const { expr } of roots) {
    for (const node of walkFormula(expr)) {
      if (node.k !== 'id' || !candidates.has(node.name)) continue;
      if (used.has(node.name)) candidates.delete(node.name);
      used.add(node.name);
    }
  }
  if (!candidates.size) return defs;
  const rewritten = roots.map(({ expr }) => rewriteFormula(expr, candidates));
  if (rewritten.some(expr => printFormula(expr).length > MAX_FORMULA_LENGTH)) return defs;
  roots.forEach((root, i) => { root.expr = rewritten[i]!; });
  return defs.filter(({ name }) => !candidates.has(name));
}

function rewriteFormula(expr: Expr, aliases: ReadonlyMap<string, Expr>, sampledProgress?: Expr): Expr {
  if (sampledProgress && expr.k === 'bin' && expr.op === '/' && sameFormula(expr, sampledProgress)) return id('sample.u');
  if (expr.k === 'id') return aliases.get(expr.name) ?? expr;
  return mapChildren(expr, (child) => rewriteFormula(child, aliases, sampledProgress));
}

/** Compose lets cannot read candidate position. Substitute candidate-dependent definitions in where. */
function composePredicate(source: Expr, definitions: Formulas): string | undefined {
  const expanded: Formulas = new Map();
  const live = liveDefinitions([source], definitions);
  const limit = 8192;
  function inline(formula: Expr): Expr | undefined {
    const result = rewriteFormula(formula, expanded);
    let size = 0;
    for (const node of walkFormula(result)) {
      size += node.k === 'id' || node.k === 'call' ? node.name.length : node.k === 'num' ? node.text.length : 1;
      if (size > limit) return;
    }
    if (printFormula(result).length <= limit) return result;
  }
  for (const [name, formula] of definitions) {
    if (!live.has(name)) continue;
    const value = inline(formula);
    if (value === undefined) return undefined;
    expanded.set(name, value);
  }
  const result = inline(source);
  return result === undefined ? undefined : printFormula(result);
}

function continuation(lines: string[]): string[] {
  return lines.map((line, i) => i === lines.length - 1 ? line : line + ' \\');
}

function emitted(lines: string[]): UnitEmit {
  return { lines, commands: 1 };
}

// The line number and origin are the only per-placement parts of a spawn.
// Keep these separate from user formulas, comments and diagnostic text.
interface CommandPlan {
  kind: 'emitter' | 'compose';
  parts: string[];
}

function renderPlan(unit: SpawnCommon, line: number, { kind, parts }: CommandPlan): UnitEmit {
  const name = `cb_${unit.family === 'conditional' ? 'cond' : unit.family}_${line}`;
  const header = `pdraw particle ${kind} ${name} at ${unit.posTokens.join(' ')}`;
  if (kind === 'compose') return emitted(continuation([header + ' {', ...parts]));
  const command = header + ' ' + parts.join(' ');
  return emitted(command.length <= 360 ? [command] : continuation([header, ...parts.map(part => '  ' + part)]));
}

function groupNames(raw: string | undefined, lower: Lowering): string[] {
  if (raw === undefined || raw === 'null') return [];
  const groups = raw.split('|');
  while (raw !== '' && groups.at(-1) === '') groups.pop();
  const names = new Set<string>();
  for (const group of groups) {
    const name = /^[A-Za-z0-9_.:-]+$/.test(group)
      ? `cb_legacy_id_${group}`
      : 'cb_legacy_hex_' + group.split('').map((character) => character.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    if (name.length <= 64) names.add(name);
    else lower.note(DIAG.GROUP, `group '${group}' exceeds the ParticleDrawing name limit after encoding`);
  }
  return [...names];
}

function colorValue(rhs: Expr): Expr {
  if (rhs.k === 'num') return num(clampColor(rhs.v));
  return call('clamp', rhs, zero, num(1));
}

function clampColor(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function addHeaderColor(spawn: Formulas, color: number[]): void {
  for (const [index, member] of [...CHANNELS.values()].entries()) {
    const value = clampColor(color[index]!);
    if (value !== 1) spawn.set(`color.${member}`, num(value));
  }
}

function initialReads(unit: SpawnCommon, color: number[]): Formulas {
  const reads = new Map([...MOD_FIELDS].map((field) => [field, zero]));
  reads.set('age', num(unit.age ?? 0));
  for (const [index, field] of [...CHANNELS.keys()].entries()) reads.set(field, num(color[index]!));
  return reads;
}

function setPositionReads(reads: Formulas, current: string, initial?: string): void {
  function polar(base: string): [Expr, Expr, Expr] {
    const [x, y, z] = AXES.map((axis) => id(`${base}.${axis}`)) as [Expr, Expr, Expr];
    const [xx, yy, zz] = [x, y, z].map((axis) => call('pow', axis, num(2))) as [Expr, Expr, Expr];
    return [
      call('sqrt', bin('+', bin('+', xx, yy), zz)),
      call('atan2', z, x),
      call('atan2', y, call('sqrt', bin('+', xx, zz))),
    ];
  }
  AXES.forEach((axis) => reads.set(axis, id(`${current}.${axis}`)));
  const currentPolar = polar(current);
  for (const [index, field] of [...POLAR].entries()) reads.set(field, currentPolar[index]!);
  if (initial !== undefined) {
    AXES.forEach((axis) => reads.set('d' + axis, id(`${initial}.${axis}`)));
    const initialPolar = polar(initial);
    for (const [index, field] of [...POLAR].entries()) reads.set('d' + field, initialPolar[index]!);
  }
}

function sources(program: Program): Set<string> {
  const names = new Set<string>();
  for (const stmt of program) {
    for (const expr of stmt.k === 'expr' ? [stmt.e] : stmt.values) collectIds(expr, names);
  }
  return names;
}

/** Only names read before the first assignment need a value from the previous tick. */
function readBeforeWrite(program: Program, { firstRead, firstWrite } = scanWriteReadOrder(program)): Set<string> {
  return new Set([...firstWrite].flatMap(([name, index]) => (firstRead.get(name) ?? Infinity) <= index ? [name] : []));
}

function motion(unit: SpawnCommon, lower: Lowering, spawn: Formulas, normalizeU?: Expr, parsed?: Program) {
  const move: Formulas = new Map();
  const states: Formulas = new Map();
  if (!unit.expression) {
    for (const [index, axis] of AXES.entries()) {
      const speed = (unit.speed ?? ZERO)[index]!;
      if (speed !== 0) spawn.set(`velocity.${axis}`, num(speed));
    }
    return { move, states, kill: undefined };
  }

  const program = parsed ?? parseExpression(unit.expression);
  const reads = initialReads(unit, unit.color ?? WHITE);
  setPositionReads(reads, 'pos', 'initial.pos');
  reads.set('age', age);
  reads.set('life', id('particle.lifeTicks'));
  if (normalizeU !== undefined) reads.set('u', normalizeU);
  for (const axis of AXES) reads.set(`v${axis}`, id(`velocity.${axis}`));
  for (const [field, member] of CHANNELS) reads.set(field, id(`color.${member}`));

  const step = unit.speedStep ?? 1;
  const timer = 'cb_motion_time';
  if (step === 1) reads.set('t', motionTick);
  else if (Number.isInteger(step)) reads.set('t', step === 0 ? zero : bin('*', motionTick, num(step)));
  else {
    reads.set('t', id(timer));
    states.set(timer, bin('+', id(timer), num(step)));
  }

  const locals = new Map<string, string>();
  for (const name of readBeforeWrite(program)) {
    if (MOD_FIELDS.has(name)) continue;
    const key = `cb_state_${name.slice(0, 32)}_${locals.size + 1}`;
    reads.set(name, id(key));
    locals.set(name, key);
  }

  let kill: Expr | undefined;
  for (const stmt of program) {
    if (stmt.k === 'expr') {
      lower.formula(stmt.e, reads, true);
      continue;
    }
    const values = lower.assignment(stmt, reads, true);
    stmt.targets.forEach((target, index) => {
      const rhs = values[index] ?? zero;
      const channel = CHANNELS.get(target);
      if (target === 't') {
        lower.note(DIAG.RO_T, "write to read-only motion 't' ignored");
        return;
      }
      if (RECORD_ONLY_FIELDS.has(target)) {
        lower.note(DIAG.REC_FIELD, `record-only write to '${target}' ignored (motion context)`, 'info');
        reads.set(target, lower.bind(target, rhs, true));
        return;
      }
      if (VELOCITY_FIELDS.has(target)) move.set(`velocity.${target[1]}`, rhs);
      else if (channel !== undefined) move.set(`color.${channel}`, colorValue(rhs));
      else if (target === 'destroy') kill = bin('&&', moving, bin('!=', rhs, zero));
      else {
        const state = locals.get(target);
        if (state !== undefined) states.set(state, rhs);
      }
      reads.set(target, lower.bind(target, rhs, true));
    });
  }

  if (!states.size) return { move, states, kill };
  const live = liveDefinitions([...move.values(), ...(kill ? [kill] : [])], new Map([...definitionValues(lower.lets.values()), ...states]));
  for (const [state, rhs] of states) {
    if (live.has(state)) move.set(state, rhs);
    else states.delete(state);
  }
  return { move, states, kill };
}

interface Emitter {
  motionProgram?: Program;
  sample: string;
  candidates: number;
  rate?: number;
  spawn: Formulas;
  filter?: Expr;
  groups?: string[];
  normalizeU?: Expr;
}

function block(name: string, fields: Iterable<readonly [string, Expr]>): string {
  return `${name} { ${[...fields].map(([target, value]) => `${target} = ${printFormula(value)}`).join('; ')} }`;
}

function staticCompose(unit: SpawnCommon, lower: Lowering, draw: string, lets: string[] = []): UnitEmit {
  const [r, g, b, a] = (unit.color ?? WHITE).map((value) => fmt(clampColor(value)));
  const texture = lower.texture(unit);
  const life = lower.lifetime(unit.age);
  const parts = [
    ...lets.map((statement) => `  ${statement}`),
    `  ${draw}`,
    `  look { texture ${texture}; color = rgb(${r}, ${g}, ${b}); alpha = ${a}; glow none }`,
    ...(life === undefined ? [] : [`  life ${life}`]),
    '}',
  ];
  lower.plan = { kind: 'compose', parts };
  return renderPlan(unit, lower.line, lower.plan);
}

function staticLookColor(spawn: Formulas, move: Formulas, definitions: Definition[], roots: FormulaUse[]): string {
  if ([...move.keys()].some((field) => field.startsWith('color.'))) return '';
  const channels = [...CHANNELS.values()].map((member) => `color.${member}`);
  if (!channels.some((field) => spawn.has(field))) return '';
  // `look` sets the input color before spawn. Formulas may observe both that snapshot and the live color.
  for (const { expr } of [...definitions, ...roots]) {
    for (const node of walkFormula(expr)) {
      if (node.k === 'id' && (node.name === 'color' || node.name.startsWith('color.'))) return '';
    }
  }

  const constants = new Map(MATH_CONSTANTS);
  for (const { name, expr } of definitions) {
    const value = evalConst(expr, constants);
    if (value !== null) constants.set(name, value);
  }
  const color = channels.map((field) => {
    const expr = spawn.get(field);
    if (expr === undefined) return 1;
    // The generated color clamp surrounds the scalar assignment value.
    const value = evalConst(expr.k === 'call' && expr.name === 'clamp' ? expr.args[0]! : expr, constants);
    return value === null ? null : clampColor(value);
  });
  if (!color.every((value) => value !== null)) return '';
  const bytes = color.map((value) => Math.round(value * 255));
  const alpha = color[3]!;
  if (alpha > 0 && alpha < 1 && (bytes[3] === 0 || bytes[3] === 255)) return '';
  for (const field of channels) spawn.delete(field);
  if (bytes.every((value) => value === 255) && alpha === 1) return '';
  return ' color #' + bytes.slice(0, alpha === 1 ? 3 : 4).map((value) => value.toString(16).padStart(2, '0')).join('');
}

function fieldUses(fields: Formulas, phase: Phase) {
  return [...fields].map(([name, expr]) => ({ name, expr, phase }));
}

function flat(unit: SpawnCommon, lower: Lowering, plan: Emitter): UnitEmit {
  const { spawn, filter, candidates, normalizeU } = plan;
  const groups = plan.groups ?? groupNames(unit.group, lower);
  const texture = lower.texture(unit);
  const life = lower.lifetime(unit.age);
  const { move, states, kill } = motion(unit, lower, spawn, normalizeU, plan.motionProgram);
  const filterUse: FormulaUse[] = filter ? [{ expr: filter, phase: 'birth' }] : [];
  const killUse: FormulaUse[] = kill ? [{ expr: kill, phase: 'motion' }] : [];
  const definitions = [...lower.lets.values()];
  const definitionMap = definitionValues(definitions);
  const live = (roots: FormulaUse[]) => liveDefinitions(roots.map(({ expr }) => expr), definitionMap);
  const moveUses = fieldUses(move, 'motion');
  let spawnUses = fieldUses(spawn, 'birth');
  let roots = [...spawnUses, ...filterUse, ...killUse, ...moveUses];
  const liveLets = () => {
    if (!definitions.length) return definitions;
    const needed = live(roots);
    return definitions.filter(({ name }) => needed.has(name));
  };
  let lets = liveLets();
  const color = staticLookColor(spawn, move, lets, roots);
  if (spawn.size !== spawnUses.length) {
    spawnUses = fieldUses(spawn, 'birth');
    roots = [...spawnUses, ...filterUse, ...killUse, ...moveUses];
    lets = liveLets();
  }
  if (lower.options.mode === 'optimized' && (unit.family !== 'normal' || unit.expression) && roots.some(({ expr }) => expr.k !== 'num')) {
    lets = extractCommon(lets, roots, lower.scalarInput);
    lets = inlineShortLets(lets, roots);
  }
  const parts = [
    plan.sample,
    ...groups.map((group) => `with group ${group}`),
    ...[...states.keys()].map((state) => `with state ${state} 0`),
  ];
  // Flat lets also run at birth. Motion-only formulas read live inputs from the first tick onward.
  if (lets.length > 0) parts.push(block('let', lets.map(({ name, expr, phase }) => [name,
    phase === 'motion' ? { k: 'tern', c: moving, a: expr, b: zero } : expr,
  ])));
  if (spawnUses.length > 0) parts.push(block('spawn', spawnUses.map(({ name, expr }) => [name, expr])));
  if (filterUse[0]) parts.push(`filter "${printFormula(filterUse[0].expr)}"`);
  if (killUse[0]) parts.push(`kill "${printFormula(killUse[0].expr)}"`);
  if (moveUses.length > 0) parts.push(block('move', moveUses.map(({ name, expr }) => [name, expr])));
  parts.push(`look texture ${texture}${color} glow none`);
  if (life !== undefined) parts.push(`life ${life}`);
  const rate = Math.min(lower.options.maxEmissionRate, MAX_RATE, plan.rate ?? MAX_RATE);
  if (plan.rate === undefined && candidates > rate) {
    lower.note(DIAG.BURST_BATCHED, `${candidates} candidates will be processed in batches of up to ${rate} per tick`, 'info');
  }
  parts.push(`rate ${rate >= candidates ? 'all' : rate} max all burst instanced`);
  lower.plan = { kind: 'emitter', parts };
  return renderPlan(unit, lower.line, lower.plan);
}

function skip(unit: { text?: string }, lower: Lowering, code: string, reason: string): UnitEmit {
  lower.note(code, reason);
  return {
    lines: [
      `# [cb2pdraw] line ${lower.line}: skipped: ${reason} (${code})`,
      `# original: ${unit.text ?? ''}`,
    ],
    commands: 0,
  };
}

function limitedCount(value: number, cap: number, lower: Lowering): number {
  if (value > cap) lower.note(DIAG.COUNTCLAMP, `sample count ${value} clamped to ${cap}`);
  return Math.min(value, cap);
}

function normal(unit: NormalUnit, lower: Lowering): UnitEmit {
  if (unit.count <= 0) return skip(unit, lower, DIAG.COUNT0, 'count <= 0');
  const count = limitedCount(unit.count, Math.min(lower.options.maxEmissionRate, MAX_RATE), lower);
  const spawn: Formulas = new Map();
  addHeaderColor(spawn, unit.color ?? WHITE);
  const optimized = lower.options.mode === 'optimized';
  let seed = bin('*', id('sample.index'), num(7919));
  if (optimized && unit.range.filter(v => v !== 0).length >= 2) {
    lower.lets.set('cb_seed', { name: 'cb_seed', expr: seed, phase: 'birth' });
    seed = id('cb_seed');
  }
  const turn = optimized ? id('TAU') : bin('*', num(2), id('PI'));
  for (const [index, axis] of AXES.entries()) {
    const std = unit.range[index]!;
    if (std === 0) continue;
    const salt = lower.options.seed + 2 * index;
    const a = call('rand', bin('+', seed, num(salt)));
    const b = call('rand', bin('+', seed, num(salt + 1)));
    const radius = call('sqrt', bin('*', num(-2), call('ln', call('max', a, num(1e-12)))));
    const angle = bin('*', turn, b);
    spawn.set(`pos.${axis}`, bin('*', bin('*', radius, call('cos', angle)), num(std)));
  }
  return flat(unit, lower, { sample: `sample count ${count}`, candidates: count, spawn });
}

function parameterCompose(
  unit: ParameterUnit, lower: Lowering, count: number,
  position: Expr, sampleTime: Expr, normalizeU: Expr | undefined,
): UnitEmit | undefined {
  const live = liveDefinitions([position], definitionValues(lower.lets.values()));
  const definitions = [...lower.lets.values()].filter((def) => live.has(def.name));
  const unavailable = /^(?:time|particle|pos|color|initial)(?:\.|$)/;
  for (const source of [position, ...definitions.map(({ expr }) => expr)]) {
    for (const node of walkFormula(source)) {
      if (node.k === 'id' && unavailable.test(node.name)) return;
    }
  }

  // A range emitter uses sample.u for t. A compose curve uses it for progress.
  const aliases: Formulas = new Map();
  if (normalizeU !== undefined) {
    const index = id('sample.index');
    const offset = unit.step === 1 ? index : bin('*', num(unit.step), index);
    const time = unit.begin === 0 ? offset : bin('+', num(unit.begin), offset);
    aliases.set('sample.u', count === 1 ? num(unit.begin) : time);
  }
  const rewrite = (source: Expr) => rewriteFormula(source, aliases, normalizeU);

  const retained: Definition[] = [];
  for (const { name: target, expr } of definitions) {
    const value = rewrite(expr);
    if (sameFormula(expr, sampleTime) || normalizeU && sameFormula(expr, normalizeU) ||
        expr.k === 'id' && (/^sample\.(?:index|count|u)$/.test(expr.name) || CONSTANTS.has(expr.name))) {
      aliases.set(target, value);
      continue;
    }
    retained.push({ name: target, expr: value, phase: 'birth' });
  }
  const root: FormulaUse = { expr: rewrite(position), phase: 'birth' };
  const lets: string[] = [];
  const shared = extractCommon(retained, [root], lower.scalarInput);
  for (const { name: target, expr } of inlineShortLets(shared, [root])) {
    const value = printFormula(expr);
    if (value.length > MAX_FORMULA_LENGTH) return;
    lets.push(`let ${target} = ${value};`);
  }
  const curve = printFormula(root.expr);
  if (curve.length > MAX_FORMULA_LENGTH) return;
  return staticCompose(unit, lower, `draw curve ${curve} render points samples ${count}`, lets);
}

function parameter(unit: ParameterUnit, lower: Lowering): UnitEmit {
  if (unit.step <= 0) return skip(unit, lower, DIAG.NSTEP, `step ${unit.step} must be positive`);
  if (unit.end < unit.begin) return skip(unit, lower, DIAG.REVERSE, `end ${unit.end} is below begin ${unit.begin}`);

  const requested = axisCount(unit.begin, unit.end, unit.step);
  const cap = unit.tick ? Math.min(lower.options.maxTick, MAX_SAMPLES) : Math.min(lower.options.maxEmissionRate, MAX_RATE);
  const count = limitedCount(requested, cap, lower);
  const end = count === requested ? unit.end : unit.begin + (count - 1) * unit.step;
  const isRange = Number.isFinite(end) && axisCount(unit.begin, end, unit.step) === count;
  const sample = isRange
    ? `sample range ${fmt(unit.begin)} ${fmt(end)} ${fmt(unit.step)}`
    : `sample count ${count}`;
  const sampleTime = isRange ? id('sample.u') : bin('+', num(unit.begin), bin('*', num(unit.step), id('sample.index')));
  const normalizeU = isRange ? count === 1 ? zero : bin('/', id('sample.index'), num(count - 1)) : undefined;

  const rgba = unit.family.startsWith('rgba');
  const polar = unit.family.includes('polar');
  const canCompose = lower.options.mode === 'optimized' && !unit.tick && !rgba && !unit.expression &&
    (unit.speed ?? ZERO).every((v) => v === 0) && unit.group === undefined && (unit.age ?? 0) >= 0;
  const color = rgba ? WHITE : unit.color ?? WHITE;
  const reads = initialReads(unit, color);
  reads.set('t', sampleTime);
  if (normalizeU !== undefined) reads.set('u', normalizeU);
  const constants = canCompose && polar
    ? new Map([...MATH_CONSTANTS, ...[...reads].map(([field, source]) => [field, source.k === 'num' ? source.v : NaN] as const)])
    : undefined;
  constants?.set('n', count);
  if (count === 1) {
    constants?.set('i', 0);
    constants?.set('t', unit.begin);
  }
  const spawn: Formulas = new Map();
  const positions = polar ? POLAR : CARTESIAN;
  const writes: Formulas = new Map();

  if (unit.paramExpr) {
    const program = parseExpression(unit.paramExpr);
    const order = scanWriteReadOrder(program);
    const preceding = readBeforeWrite(program, order);
    if ([...preceding].some((name) => name !== 't' && (!MOD_FIELDS.has(name) || positions.has(name) || rgba && COLOR_FIELDS.has(name)))) {
      lower.note(DIAG.SAMPLE_STATE, 'parameter expression reads a value before writing it; each sample starts with its own defaults');
    }
    // Names assigned by the legacy program shadow target aliases from its first statement.
    for (const name of preceding) if (!reads.has(name)) reads.set(name, zero);
    for (const stmt of program) {
      if (stmt.k === 'expr') {
        lower.formula(stmt.e, reads);
        continue;
      }
      const expressions = lower.assignmentValues(stmt);
      const values = expressions.map((expr) => lower.formula(expr, reads));
      // Evaluate on the same snapshot as all right-hand sides of the assignment.
      const known = constants && expressions.map((expr, index) => {
        const value = values[index]!;
        return value.k === 'num' ? value.v : evalConst(simplifyExpr(expr), constants) ?? NaN;
      });
      stmt.targets.forEach((target, index) => {
        const rhs = values[index] ?? zero;
        if (target === 't') {
          lower.note(DIAG.RO_T, "write to read-only parameter 't' ignored");
          return;
        }
        constants?.set(target, known?.[index] ?? NaN);
        if (COLOR_FIELDS.has(target) && !rgba) {
          lower.note(DIAG.RGBA_IGNORED, 'color writes in parameter expression ignored for non-rgba family (header color used)', 'info');
          reads.set(target, lower.bind(target, rhs));
          return;
        }
        if (MOD_FIELDS.has(target) && !positions.has(target) && !COLOR_FIELDS.has(target)) {
          lower.note(DIAG.REC_FIELD, `record-only write to '${target}' ignored (static context)`, 'info');
          reads.set(target, lower.bind(target, rhs));
          return;
        }
        writes.set(target, rhs);
        if (lower.options.mode !== 'optimized' || order.everRead.has(target) || (polar && positions.has(target))) {
          reads.set(target, lower.bind(target, rhs));
        }
      });
    }
  }

  if (![...positions].some((name) => writes.has(name))) {
    lower.note(DIAG.NOPOS, polar
      ? 'no polar position field written by parameter expression; particles stay at emitter origin'
      : 'no position field written by parameter expression; particles stay at emitter origin', 'info');
  }
  const distance = reads.get('dis')!;
  const azimuth = reads.get('s1')!;
  const elevation = reads.get('s2')!;
  if (canCompose && !lower.once.has(DIAG.SAMPLE_STATE)) {
    let position: Expr;
    if (polar) {
      // The legacy zero-distance path skips the angles altogether.
      const theta = isZero(distance) ? zero : azimuth;
      const phi = isZero(distance) ? zero : elevation;
      const radius = constants?.get('dis');
      const angle = constants?.get('s2');
      if (isZero(distance) || angle === 0) position = call('polar', distance, theta);
      else if (Number.isFinite(radius) && Number.isFinite(angle)) {
        position = call('polar', bin('*', distance, call('cos', phi)), theta, bin('*', distance, call('sin', phi)));
      } else position = call('spherical', distance, theta, phi);
    } else {
      position = call('vec3', ...AXES.map((axis) => writes.get(axis) ?? zero));
    }
    const composed = parameterCompose(unit, lower, count, position, sampleTime, normalizeU);
    if (composed !== undefined) return composed;
  }

  if (polar) {
    if (!isZero(distance)) {
      const planar = isZero(elevation) ? distance : bin('*', distance, call('cos', elevation));
      spawn.set('pos.x', isZero(azimuth) ? planar : bin('*', planar, call('cos', azimuth)));
      if (!isZero(elevation)) spawn.set('pos.y', bin('*', distance, call('sin', elevation)));
      if (!isZero(azimuth)) spawn.set('pos.z', bin('*', planar, call('sin', azimuth)));
    }
  } else {
    for (const axis of AXES) {
      const value = writes.get(axis);
      if (value !== undefined && !isZero(value)) spawn.set(`pos.${axis}`, value);
    }
  }
  if (rgba) {
    for (const [field, member] of CHANNELS) {
      const value = writes.get(field);
      if (value !== undefined) spawn.set(`color.${member}`, colorValue(value));
    }
  } else addHeaderColor(spawn, color);

  let rate: number | undefined;
  if (unit.tick) {
    const maximum = Math.min(lower.options.maxEmissionRate, MAX_RATE);
    rate = Math.min(maximum, Math.max(1, unit.cpt));
    if (rate !== unit.cpt) lower.note(DIAG.COUNTCLAMP, `cpt=${unit.cpt} clamped to ${rate}`, 'warning', DIAG.COUNTCLAMP + '|rate');
  }
  return flat(unit, lower, { sample, candidates: count, rate, spawn, normalizeU });
}

interface GridAxis {
  count: number;
  from: number;
  to: number;
}

function axisCount(from: number, to: number, step: number): number {
  return Math.floor((to - from) / step + 1e-9) + 1;
}

function gridTokens(axes: GridAxis[], step: number): string {
  return `grid from ${axes.map((axis) => fmt(axis.from)).join(' ')} to ${axes.map((axis) => fmt(axis.to)).join(' ')} step ${fmt(step)}`;
}

function literal(expr: Expr): number | null {
  return expr.k === 'num' ? expr.v : expr.k === 'un' && expr.op === '-' && expr.e.k === 'num' ? -expr.e.v : null;
}

function conjuncts(expr: Expr): Expr[] {
  if (expr.k === 'bin' && (expr.op === '&' || expr.op === '&&')) return [...conjuncts(expr.a), ...conjuncts(expr.b)];
  return [expr];
}

function axisBand(expr: Expr): { axis: string; center: Expr; width: number; inclusive: boolean } | undefined {
  if (expr.k !== 'bin' || (expr.op !== '<' && expr.op !== '<=') ||
      expr.a.k !== 'call' || expr.a.name !== 'abs' || expr.a.args.length !== 1) return;
  const diff = expr.a.args[0]!;
  const width = literal(expr.b);
  if (width === null || width <= 0 || !Number.isFinite(width)) return;
  if (diff.k === 'id' && CARTESIAN.has(diff.name)) return { axis: diff.name, center: zero, width, inclusive: expr.op === '<=' };
  if (diff.k !== 'bin' || diff.op !== '-') return;
  if (diff.a.k === 'id' && CARTESIAN.has(diff.a.name)) return { axis: diff.a.name, center: diff.b, width, inclusive: expr.op === '<=' };
  if (diff.b.k === 'id' && CARTESIAN.has(diff.b.name)) return { axis: diff.b.name, center: diff.a, width, inclusive: expr.op === '<=' };
  return;
}

/** Locate bounds on actual grid coordinates. Reassociating (origin + i*step)
 * + j*step may shift a point by an ulp, enough to change a later filter. */
function trimAxis(axis: GridAxis, step: number, below: (v: number) => boolean, above: (v: number) => boolean) {
  const { from, count } = axis;
  if (count <= 1 || !Number.isSafeInteger(count)) return;
  const at = (i: number) => from + i * step;
  function first(test: (v: number) => boolean) {
    let lo = 0, hi = count;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (test(at(mid))) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  let start = first(v => !below(v));
  const end = first(above);
  if (start >= end) return;
  if (end - start > 16_384) start = 0;
  if (start) {
    const next = at(start);
    for (let i = 1; i < end - start; i++) {
      if (next + i * step !== at(start + i)) {
        start = 0;
        break;
      }
    }
  }
  if (!start && end === count) return;
  const left = at(start), right = at(end - 1);
  if (axisCount(left, right, step) !== end - start) return;
  axis.from = left;
  axis.to = right;
  axis.count = end - start;
}

function trimComparison(expr: Expr, axes: GridAxis[], step: number) {
  if (expr.k !== 'bin' || !['<', '>', '<=', '>=', '=='].includes(expr.op)) return;
  const reversed = expr.b.k === 'id';
  const axis = reversed ? expr.b : expr.a;
  if (axis.k !== 'id' || !CARTESIAN.has(axis.name)) return;
  const bound = literal(reversed ? expr.a : expr.b);
  if (bound === null || !Number.isFinite(bound)) return;
  const inclusive = expr.op.endsWith('=');
  const lower = expr.op === '==' || (expr.op.startsWith('>') !== reversed);
  const upper = expr.op === '==' || !lower;
  trimAxis(axes[AXES.findIndex(a => a === axis.name)]!, step,
    v => lower && (inclusive ? v < bound : v <= bound),
    v => upper && (inclusive ? v > bound : v >= bound));
}

const GRID_FIELDS = new Set([
  ...MOD_FIELDS, ...CONSTANTS,
  'abs', 'acos', 'asin', 'atan', 'atan2', 'ceil', 'cos', 'exp', 'floor', 'ln',
  'log', 'max', 'min', 'pow', 'round', 'sign', 'sin', 'sqrt', 'tan',
]);

function optimizeGrid(
  axes: GridAxis[],
  step: number,
  predicate: Program,
  dependencies: Set<string>,
  allowSlices: boolean,
): Expr | undefined {
  if (predicate.length !== 1 || predicate[0]?.k !== 'expr' || [...dependencies].some((name) => !GRID_FIELDS.has(name))) return;
  if (axes.some((axis) => step <= Math.max(Math.abs(axis.from), Math.abs(axis.to)) * Number.EPSILON * 8)) return;
  const bands = [];
  for (const expr of conjuncts(predicate[0].e)) {
    const band = axisBand(expr);
    if (!band) {
      trimComparison(expr, axes, step);
      continue;
    }
    const center = literal(band.center);
    if (center === null) {
      bands.push(band);
      continue;
    }
    if (!Number.isFinite(center)) continue;
    const outside = (d: number) => band.inclusive ? d > band.width : d >= band.width;
    trimAxis(axes[AXES.findIndex(axis => axis === band.axis)]!, step,
      v => outside(center - v), v => outside(v - center));
  }
  const [x, y, z] = axes as [GridAxis, GridAxis, GridAxis];
  if (!allowSlices || x.count * z.count > 65_536 || y.count <= 1 || !Number.isSafeInteger(y.count)) return;
  for (const band of bands) {
    if (band.axis !== 'y' || band.width >= step / 2) continue;
    const reads = new Set<string>();
    collectReadIds(band.center, reads);
    if (!reads.size || [...reads].some((name) => name !== 'x' && name !== 'z')) continue;

    if (finiteSurface(band.center, x, y.from, z, step)) return band.center;
    // An inconclusive bound may still be safe on the discrete grid.
    const env = new Map<string, number>();
    let proven = true;
    for (let zi = 0; proven && zi < z.count; zi++) {
      env.set('z', z.from + zi * step);
      for (let xi = 0; xi < x.count; xi++) {
        env.set('x', x.from + xi * step);
        const height = evalConst(band.center, env);
        if (height === null || !Number.isFinite((height - y.from) / step)) {
          proven = false;
          break;
        }
      }
    }
    if (proven) return band.center;
  }
  return;
}

function predicateFormula(unit: ConditionalUnit, lower: Lowering, program: Program, position: string): Expr | undefined {
  const reads = initialReads(unit, unit.color ?? WHITE);
  setPositionReads(reads, position);
  for (const name of readBeforeWrite(program)) {
    if (!CARTESIAN.has(name) && !POLAR.has(name)) {
      lower.note(DIAG.SAMPLE_STATE, 'conditional expression reads a value before writing it; each candidate starts with its own defaults');
    }
    if (!reads.has(name)) reads.set(name, zero);
  }
  let result: Expr | undefined;
  for (const [index, stmt] of program.entries()) {
    if (stmt.k === 'expr') {
      const text = lower.formula(stmt.e, reads, false, true);
      if (index === program.length - 1) result = text;
      continue;
    }
    const values = lower.assignment(stmt, reads);
    stmt.targets.forEach((target, i) => reads.set(target, lower.bind(target, values[i] ?? zero)));
    if (index === program.length - 1 && stmt.targets.length === 1) result = values[0];
  }
  return result;
}

function conditional(unit: ConditionalUnit, lower: Lowering): UnitEmit {
  if (unit.step <= 0) return skip(unit, lower, DIAG.NSTEP, `step ${unit.step} must be positive`);
  const pred = unit.predicate.trim().toLowerCase() === 'null' ? [] : parseExpression(unit.predicate);
  if (pred.length === 0 && unit.predicate.trim().toLowerCase() !== 'null') {
    return skip(unit, lower, DIAG.EXPR_PARSE, 'predicate contains no expression');
  }
  const motionProgram = unit.expression ? parseExpression(unit.expression) : [];
  const axes = unit.range.map((radius) => ({ from: -radius, to: radius, count: axisCount(-radius, radius, unit.step) }));
  const cells = () => axes.reduce((product, axis) => product * axis.count, 1);
  const original = cells();
  const nativeRate = Math.min(lower.options.maxEmissionRate, MAX_RATE);
  const groups = groupNames(unit.group, lower);
  const staticDraw = motionProgram.length === 0 && (unit.speed ?? ZERO).every((v) => v === 0) && groups.length === 0;
  const composeScope = ![...sources(pred)].some((ref) => ['time', 'dt', 'progress', 'pos', 'color', 'initial', 'random', 'rand'].includes(ref));

  // Never pull a later batch's births into the first tick by shrinking the grid.
  const slice = lower.options.mode === 'optimized' && original <= nativeRate
    ? optimizeGrid(axes, unit.step, pred, sources([...pred, ...motionProgram]), !staticDraw || !composeScope)
    : undefined;
  const count = cells();
  if (!Number.isSafeInteger(count) || count > MAX_SAMPLES) return skip(unit, lower, DIAG.GRIDHUGE, `grid has ${count} candidates; limit is ${MAX_SAMPLES}`);
  const candidates = slice ? axes[0]!.count * axes[2]!.count : count;
  if (candidates > 8192) lower.note(DIAG.GRIDBIG, `grid has ${candidates} candidates before filtering`, 'info');

  const useCompose = staticDraw && composeScope && count <= MAX_RATE && (unit.age ?? 0) >= 0;
  if (useCompose) {
    const raw = predicateFormula(unit, lower, pred, 'sample.pos');
    if (raw === undefined && pred.length > 0) return skip(unit, lower, DIAG.EXPR_PARSE, 'predicate does not yield a scalar result');
    const filter = raw === undefined ? undefined : composePredicate(raw, definitionValues(lower.lets.values()));
    if (raw === undefined || filter !== undefined) {
      const where = filter === undefined ? '' : ` where (${filter})`;
      return staticCompose(unit, lower, `draw ${gridTokens(axes, unit.step)}${where} render points`);
    }
  }

  const spawn: Formulas = new Map();
  addHeaderColor(spawn, unit.color ?? WHITE);
  const filter = predicateFormula(unit, lower, pred, 'pos');
  if (filter === undefined && pred.length > 0) return skip(unit, lower, DIAG.EXPR_PARSE, 'predicate does not yield a scalar result');

  if (slice !== undefined) {
    const y = axes[1]!;
    const height = lower.formula(slice, new Map([['x', id('pos.x')], ['z', id('pos.z')]]));
    const step = num(unit.step);
    const from = num(y.from);
    const row = call('floor', bin('+', bin('/', bin('-', height, from), step), num(0.5)));
    spawn.set('pos.y', bin('+', from, bin('*', call('clamp', row, zero, num(y.count - 1)), step)));
    axes[1] = { from: 0, to: 0, count: 1 };
  }
  return flat(unit, lower, { motionProgram, sample: `sample ${gridTokens(axes, unit.step)}`, candidates, spawn, filter, groups });
}

export function emitParsedUnit(
  unit: ParsedUnit,
  line: number,
  diags: Diagnostic[],
  options: EmitOptions,
  random: RandomState,
): UnitEmit {
  return lowerUnit(unit, new Lowering(line, diags, options, random));
}

function lowerUnit(unit: ParsedUnit, lower: Lowering): UnitEmit {
  const { line } = lower;
  switch (unit.kind) {
    case 'comment':
      return { lines: [unit.text], commands: 0 };
    case 'passthrough':
      return emitted([unit.text]);
    case 'unsupported':
      return {
        lines: [
          `# [cb2pdraw] line ${line}: skipped (${unit.code}) ${unit.reason.replace(/[\r\n]+/g, ' ')}`,
          ...(unit.hint ? [`# hint: ${unit.hint}`] : []),
          `# original: ${unit.text}`,
        ],
        commands: 0,
      };
    case 'groupRemove': {
      const lines = groupNames(unit.group, lower).map((group) => `pdraw particle emitter remove_selected group ${group} where true`);
      return { lines, commands: lines.length };
    }
    case 'normal':
      return normal(unit, lower);
    case 'parameter':
      return parameter(unit, lower);
    case 'conditional':
      return conditional(unit, lower);
  }
}

export function emitUnit(
  unit: ParsedUnit,
  line: number,
  diags: Diagnostic[],
  options: EmitOptions,
  random: RandomState,
): UnitEmit {
  return emitLine(unit, line, diags, options, random);
}

interface CachedPlan {
  plan: CommandPlan;
  diagnostics: Diagnostic[];
}

// Only normalize the three unquoted coordinates of a conventional spawn
// header. An unusual spelling (e.g. a quoted particle) still matches exact
// repeats. The marker cannot be a valid coordinate. Using the source avoids
// copying and serializing a parsed object for every cache lookup.
const ORIGIN = /^(particle(?:ex|x)\s+[\w-]+\s+[^\s"']+\s+)[~^\d.-]+\s+[~^\d.-]+\s+[~^\d.-]+(?=\s)/i;

/** One bounded cache per file. Options, including the seed, are fixed for its lifetime. */
export function createFileEmitter(options: EmitOptions, diags: Diagnostic[], lineCount: number) {
  const random = makeRandomState();
  const cache = lineCount >= 8 ? new Map<string, CachedPlan>() : undefined;
  return (unit: ParsedUnit, line: number) => emitLine(unit, line, diags, options, random, cache);
}

function emitLine(
  unit: ParsedUnit, line: number, diags: Diagnostic[], options: EmitOptions, random: RandomState,
  cache?: Map<string, CachedPlan>,
): UnitEmit {
  const start = diags.length;
  let result: UnitEmit;
  try {
    if (cache && unit.text && (unit.kind === 'parameter' || unit.kind === 'conditional' || unit.kind === 'normal')) {
      const key = unit.text.replace(ORIGIN, '$1@');
      const hit = cache.get(key);
      if (hit) {
        for (const diagnostic of hit.diagnostics) diags.push({ ...diagnostic, line });
        result = renderPlan(unit, line, hit.plan);
      } else {
        const before = random.occ;
        const lower = new Lowering(line, diags, options, random);
        result = lowerUnit(unit, lower);
        if (lower.plan && before === random.occ && cache.size < 256) {
          cache.set(key, { plan: lower.plan, diagnostics: diags.slice(start) });
        }
      }
    } else {
      result = emitParsedUnit(unit, line, diags, options, random);
    }
  } catch (err) {
    if (!(err instanceof ExprParseError)) throw err;
    report(diags, line, DIAG.EXPR_PARSE, `expression parse error: ${err.message}`);
    result = { lines: [], commands: 0 };
  }
  if (unit.kind === 'comment' || unit.kind === 'passthrough' || unit.kind === 'unsupported') return result;

  const notes = diags.slice(start).map((entry) => `# [cb2pdraw:${entry.code}] ${entry.message.replace(/[\r\n]+/g, ' ')}`);
  const source = `# [cb2pdraw] line ${line}: ${unit.text ?? ''}`;
  return { lines: [source, ...notes, ...result.lines], commands: result.commands };
}
