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
  parseExpression,
  scanWriteReadOrder,
  simplifyExpr,
  translateExpr,
  type Expr,
  type Program,
  type TranslateCtx,
} from './expr.js';
import type { ConditionalUnit, NormalUnit, ParsedUnit, ParameterUnit, SpawnCommon } from './commands.js';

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
const SAMPLE_ALIASES = new Map([
  ['i', 'sample.index'], ['n', 'sample.count'], ['u', 'sample.u'],
  ['dt', 'time.deltaTicks'], ['time', 'time.ms'],
  ['progress', 'particle.progress'], ['pos', 'pos'], ['color', 'color'], ['initial', 'initial.pos'],
]);
const CONSTANTS = new Set(['PI', 'E', 'TAU', 'HALF_PI', 'QUARTER_PI', 'DEG2RAD', 'RAD2DEG', 'true', 'false']);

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
  readonly lets = new Map<string, string>();
  readonly once = new DiagOnce();
  private version = 0;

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

  formula(expr: Expr, reads: ReadonlyMap<string, string>, motion = false, predicate = false): string {
    const ctx: TranslateCtx = {
      bind: (name) => reads.get(name) ?? SAMPLE_ALIASES.get(name) ?? (CONSTANTS.has(name) ? name : undefined),
      unknownId: (name) => this.note(
        DIAG.UNKNOWN_ID,
        `unknown ${name.endsWith('()') ? 'function' : 'identifier'} '${name}' has no binding in target scope; emitted as 0`,
        'warning',
        `${DIAG.UNKNOWN_ID}|${name}`,
      ),
      random: () => {
        const use = ++this.random.occ;
        if (use === 1) this.note(DIAG.RANDOM, 'random() usage seeded deterministically (once per file)', 'info');
        const tickSalt = motion ? ' + (particle.ageTicks - 1) * 65537' : '';
        return `rand(sample.index * 7919 + ${fmt(this.options.seed + use)}${tickSalt})`;
      },
    };
    return translateExpr(simplifyExpr(expr), ctx, predicate);
  }

  /** Materialize definitions read by later statements. Unused definitions are discarded at emission. */
  bind(target: string, rhs: string, motion = false): string {
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rhs) || /^cb_\w+$/.test(rhs)) return rhs;
    const name = `cb_tmp_${target.slice(0, 32)}_${++this.version}`;
    // Flat lets can also be evaluated at birth. Motion uses old, live-particle inputs.
    this.lets.set(name, motion ? `(particle.ageTicks > 0 ? ${rhs} : 0)` : rhs);
    return name;
  }

  assignment(
    stmt: Extract<Program[number], { k: 'assign' }>,
    reads: ReadonlyMap<string, string>,
    motion = false,
  ): string[] {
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

function liveDefinitions(roots: Iterable<string>, definitions: ReadonlyMap<string, string>): Set<string> {
  const pending = [...roots];
  const live = new Set<string>();
  while (pending.length > 0) {
    for (const name of pending.pop()!.match(/\bcb_[A-Za-z0-9_]+\b/g) ?? []) {
      const value = definitions.get(name);
      if (value === undefined || live.has(name)) continue;
      live.add(name);
      pending.push(value);
    }
  }
  return live;
}

/** Compose lets cannot read candidate position. Substitute candidate-dependent definitions in where. */
function composePredicate(source: string, definitions: ReadonlyMap<string, string>): string | undefined {
  const expanded = new Map<string, string>();
  const live = liveDefinitions([source], definitions);
  const limit = 8192;
  function inline(formula: string): string | undefined {
    let size = formula.length;
    const result = formula.replace(/\bcb_tmp_\w+\b/g, (name) => {
      const definition = expanded.get(name);
      if (definition === undefined) return name;
      size += definition.length - name.length + 2;
      return size <= limit ? `(${definition})` : name;
    });
    return size <= limit ? result : undefined;
  }
  for (const [name, formula] of definitions) {
    if (!live.has(name)) continue;
    const value = inline(formula);
    if (value === undefined) return undefined;
    expanded.set(name, value);
  }
  return inline(source);
}

function continuation(lines: string[]): string[] {
  return lines.map((line, i) => i === lines.length - 1 ? line : line + ' \\');
}

function emitted(lines: string[]): UnitEmit {
  return { lines, commands: 1 };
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

function colorValue(rhs: string): string {
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rhs)) {
    return fmt(Math.max(0, Math.min(1, Number(rhs))));
  }
  return `clamp(${rhs}, 0, 1)`;
}

function addHeaderColor(spawn: Map<string, string>, color: number[]): void {
  for (const [index, member] of [...CHANNELS.values()].entries()) {
    const value = colorValue(fmt(color[index]!));
    if (value !== '1') spawn.set(`color.${member}`, value);
  }
}

function initialReads(unit: SpawnCommon, color: number[]): Map<string, string> {
  const reads = new Map([...MOD_FIELDS].map((field) => [field, '0']));
  reads.set('age', fmt(unit.age ?? 0));
  for (const [index, field] of [...CHANNELS.keys()].entries()) reads.set(field, fmt(color[index]!));
  return reads;
}

function setPositionReads(reads: Map<string, string>, current: string, initial?: string): void {
  function polar(base: string): [string, string, string] {
    return [
      `sqrt(pow(${base}.x, 2) + pow(${base}.y, 2) + pow(${base}.z, 2))`,
      `atan2(${base}.z, ${base}.x)`,
      `atan2(${base}.y, sqrt(pow(${base}.x, 2) + pow(${base}.z, 2)))`,
    ];
  }
  AXES.forEach((axis) => reads.set(axis, `${current}.${axis}`));
  const currentPolar = polar(current);
  for (const [index, field] of [...POLAR].entries()) reads.set(field, currentPolar[index]!);
  if (initial !== undefined) {
    AXES.forEach((axis) => reads.set('d' + axis, `${initial}.${axis}`));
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
function readBeforeWrite(program: Program): Set<string> {
  const { firstRead, firstWrite } = scanWriteReadOrder(program);
  return new Set([...firstWrite].flatMap(([name, index]) => (firstRead.get(name) ?? Infinity) <= index ? [name] : []));
}

function motion(unit: SpawnCommon, lower: Lowering, spawn: Map<string, string>, normalizeU?: string) {
  const move = new Map<string, string>();
  const states = new Map<string, string>();
  if (!unit.expression) {
    for (const [index, axis] of AXES.entries()) {
      const speed = (unit.speed ?? ZERO)[index]!;
      if (speed !== 0) spawn.set(`velocity.${axis}`, fmt(speed));
    }
    return { move, states, kill: undefined };
  }

  const program = parseExpression(unit.expression);
  const reads = initialReads(unit, unit.color ?? WHITE);
  setPositionReads(reads, 'pos', 'initial.pos');
  reads.set('age', 'particle.ageTicks');
  reads.set('life', 'particle.lifeTicks');
  if (normalizeU !== undefined) reads.set('u', normalizeU);
  for (const axis of AXES) reads.set(`v${axis}`, `velocity.${axis}`);
  for (const [field, member] of CHANNELS) reads.set(field, `color.${member}`);

  const step = unit.speedStep ?? 1;
  const timer = 'cb_motion_time';
  const clock = '(particle.ageTicks - 1)';
  if (step === 1) reads.set('t', clock);
  else if (Number.isInteger(step)) reads.set('t', step === 0 ? '0' : `(${clock} * ${fmt(step)})`);
  else {
    reads.set('t', timer);
    states.set(timer, `(${timer} + ${fmt(step)})`);
  }

  const locals = new Map<string, string>();
  for (const name of readBeforeWrite(program)) {
    if (MOD_FIELDS.has(name)) continue;
    const key = `cb_state_${name.slice(0, 32)}_${locals.size + 1}`;
    reads.set(name, key);
    locals.set(name, key);
  }

  let kill: string | undefined;
  for (const stmt of program) {
    if (stmt.k === 'expr') {
      lower.formula(stmt.e, reads, true);
      continue;
    }
    const values = lower.assignment(stmt, reads, true);
    stmt.targets.forEach((target, index) => {
      const rhs = values[index] ?? '0';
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
      else if (target === 'destroy') kill = `(particle.ageTicks > 0 && (${rhs}) != 0)`;
      else {
        const state = locals.get(target);
        if (state !== undefined) states.set(state, rhs);
      }
      reads.set(target, lower.bind(target, rhs, true));
    });
  }

  const live = liveDefinitions([...move.values(), ...(kill ? [kill] : [])], new Map([...lower.lets, ...states]));
  for (const [state, rhs] of states) {
    if (live.has(state)) move.set(state, rhs);
    else states.delete(state);
  }
  return { move, states, kill };
}

interface Emitter {
  name: string;
  sample: string;
  candidates: number;
  rate?: number;
  spawn: Map<string, string>;
  filter?: string;
  groups?: string[];
  normalizeU?: string;
}

function block(name: string, fields: Iterable<readonly [string, string]>): string {
  return `${name} { ${[...fields].map(([target, value]) => `${target} = ${value}`).join('; ')} }`;
}

function staticCompose(unit: SpawnCommon, lower: Lowering, name: string, draw: string, lets: string[] = []): UnitEmit {
  const [r, g, b, a] = (unit.color ?? WHITE).map((value) => colorValue(fmt(value)));
  const texture = lower.texture(unit);
  const life = lower.lifetime(unit.age);
  return emitted(continuation([
    `pdraw particle compose ${name} at ${unit.posTokens.join(' ')} {`,
    ...lets.map((statement) => `  ${statement}`),
    `  ${draw}`,
    `  look { texture ${texture}; color = rgb(${r}, ${g}, ${b}); alpha = ${a}; glow none }`,
    ...(life === undefined ? [] : [`  life ${life}`]),
    '}',
  ]));
}

function flat(unit: SpawnCommon, lower: Lowering, plan: Emitter): UnitEmit {
  const { spawn, filter, candidates, normalizeU } = plan;
  const groups = plan.groups ?? groupNames(unit.group, lower);
  const texture = lower.texture(unit);
  const life = lower.lifetime(unit.age);
  const { move, states, kill } = motion(unit, lower, spawn, normalizeU);
  const live = liveDefinitions([...spawn.values(), ...move.values(), filter ?? '', kill ?? ''], lower.lets);
  const lets = [...lower.lets].filter(([name]) => live.has(name));
  const parts = [
    `pdraw particle emitter ${plan.name} at ${unit.posTokens.join(' ')}`,
    plan.sample,
    ...groups.map((group) => `with group ${group}`),
    ...[...states.keys()].map((state) => `with state ${state} 0`),
  ];
  if (lets.length > 0) parts.push(block('let', lets));
  if (spawn.size > 0) parts.push(block('spawn', spawn));
  if (filter !== undefined) parts.push(`filter "${filter}"`);
  if (kill !== undefined) parts.push(`kill "${kill}"`);
  if (move.size > 0) parts.push(block('move', move));
  parts.push(`look texture ${texture} glow none`);
  if (life !== undefined) parts.push(`life ${life}`);
  const rate = Math.min(lower.options.maxEmissionRate, MAX_RATE, plan.rate ?? MAX_RATE);
  if (plan.rate === undefined && candidates > rate) {
    lower.note(DIAG.BURST_BATCHED, `${candidates} candidates will be processed in batches of up to ${rate} per tick`, 'info');
  }
  parts.push(`rate ${rate >= candidates ? 'all' : rate} max all burst instanced`);
  const command = parts.join(' ');
  return emitted(command.length <= 360 ? [command] : continuation(parts.map((part, i) => i === 0 ? part : '  ' + part)));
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
  const spawn = new Map<string, string>();
  addHeaderColor(spawn, unit.color ?? WHITE);
  for (const [index, axis] of AXES.entries()) {
    const std = unit.range[index]!;
    if (std === 0) continue;
    const salt = lower.options.seed + 2 * index;
    const seed = 'sample.index * 7919';
    spawn.set(`pos.${axis}`,
      `sqrt(-2 * ln(max(rand(${seed} + ${fmt(salt)}), 1e-12))) * cos(2 * PI * rand(${seed} + ${fmt(salt + 1)})) * ${fmt(std)}`);
  }
  return flat(unit, lower, { name: `cb_normal_${lower.line}`, sample: `sample count ${count}`, candidates: count, spawn });
}

function parameterCompose(
  unit: ParameterUnit, lower: Lowering, name: string, count: number,
  position: string, sampleTime: string, normalizeU: string | undefined,
): UnitEmit | undefined {
  const live = liveDefinitions([position], lower.lets);
  const definitions = [...lower.lets].filter(([target]) => live.has(target));
  const runtimeRead = /\b(?:time|particle|pos|color|initial)\b(?!\s*\()/;
  if ([position, ...definitions.map(([, source]) => source)].some((source) => runtimeRead.test(source))) return;

  // A range emitter uses sample.u for t. A compose curve uses it for progress.
  const aliases = new Map<string, string>();
  if (normalizeU !== undefined) {
    const offset = unit.step === 1 ? 'sample.index' : `${fmt(unit.step)} * sample.index`;
    const time = unit.begin === 0 ? offset : `${fmt(unit.begin)} + ${offset}`;
    aliases.set('sample.u', count === 1 ? fmt(unit.begin) : time === 'sample.index' ? time : `(${time})`);
    if (count > 1) aliases.set(normalizeU, 'sample.u');
  }
  const rewrite = (source: string) => source.replace(
    /\(sample\.index \/ \d+\)|\b(?:sample\.u|cb_tmp_\w+)\b/g,
    (ref) => aliases.get(ref) ?? ref,
  );

  const lets: string[] = [];
  for (const [target, source] of definitions) {
    const value = rewrite(source);
    if (source === sampleTime || source === normalizeU ||
        /^sample\.(?:index|count|u)$/.test(source) || CONSTANTS.has(source)) {
      aliases.set(target, value);
      continue;
    }
    if (value.length > MAX_FORMULA_LENGTH) return;
    lets.push(`let ${target} = ${value};`);
  }
  const curve = rewrite(position);
  if (curve.length > MAX_FORMULA_LENGTH) return;
  return staticCompose(unit, lower, name, `draw curve ${curve} render points samples ${count}`, lets);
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
  const sampleTime = isRange ? 'sample.u' : `(${fmt(unit.begin)} + ${fmt(unit.step)} * sample.index)`;
  const normalizeU = isRange ? count === 1 ? '0' : `(sample.index / ${count - 1})` : undefined;

  const rgba = unit.family.startsWith('rgba');
  const polar = unit.family.includes('polar');
  const canCompose = lower.options.mode === 'optimized' && !unit.tick && !rgba && !unit.expression &&
    (unit.speed ?? ZERO).every((v) => v === 0) && unit.group === undefined && (unit.age ?? 0) >= 0;
  const color = rgba ? WHITE : unit.color ?? WHITE;
  const reads = initialReads(unit, color);
  reads.set('t', sampleTime);
  if (normalizeU !== undefined) reads.set('u', normalizeU);
  const constants = canCompose && polar
    ? new Map([...reads].map(([field, source]) => [field, Number(source)] as const))
    : undefined;
  constants?.set('n', count);
  if (count === 1) {
    constants?.set('i', 0);
    constants?.set('t', unit.begin);
  }
  const spawn = new Map<string, string>();
  const positions = polar ? POLAR : CARTESIAN;
  const writes = new Map<string, string>();

  if (unit.paramExpr) {
    const program = parseExpression(unit.paramExpr);
    const preceding = readBeforeWrite(program);
    if ([...preceding].some((name) => name !== 't' && (!MOD_FIELDS.has(name) || positions.has(name) || rgba && COLOR_FIELDS.has(name)))) {
      lower.note(DIAG.SAMPLE_STATE, 'parameter expression reads a value before writing it; each sample starts with its own defaults');
    }
    // Names assigned by the legacy program shadow target aliases from its first statement.
    for (const name of preceding) if (!reads.has(name)) reads.set(name, '0');
    for (const stmt of program) {
      if (stmt.k === 'expr') {
        lower.formula(stmt.e, reads);
        continue;
      }
      const expressions = lower.assignmentValues(stmt);
      const values = expressions.map((expr) => lower.formula(expr, reads));
      // Evaluate on the same snapshot as all right-hand sides of the assignment.
      const known = constants && expressions.map((expr, index) => {
        const numeric = Number(values[index]);
        return Number.isFinite(numeric) ? numeric : evalConst(simplifyExpr(expr), constants) ?? NaN;
      });
      stmt.targets.forEach((target, index) => {
        const rhs = values[index] ?? '0';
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
        reads.set(target, lower.bind(target, rhs));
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
  const name = `cb_${unit.family}_${lower.line}`;
  if (canCompose && !lower.once.has(DIAG.SAMPLE_STATE)) {
    let position: string;
    if (polar) {
      // The legacy zero-distance path skips the angles altogether.
      const theta = distance === '0' ? '0' : azimuth;
      const phi = distance === '0' ? '0' : elevation;
      position = constants?.get('s2') === 0
        ? `polar(${distance}, ${theta})`
        : `spherical(${distance}, ${theta}, ${phi})`;
    } else {
      position = `vec3(${AXES.map((axis) => writes.get(axis) ?? '0').join(', ')})`;
    }
    const composed = parameterCompose(unit, lower, name, count, position, sampleTime, normalizeU);
    if (composed !== undefined) return composed;
  }

  if (polar) {
    if (distance !== '0') {
      const planar = elevation === '0' ? distance : `(${distance} * cos(${elevation}))`;
      spawn.set('pos.x', azimuth === '0' ? planar : `${planar} * cos(${azimuth})`);
      if (elevation !== '0') spawn.set('pos.y', `${distance} * sin(${elevation})`);
      if (azimuth !== '0') spawn.set('pos.z', `${planar} * sin(${azimuth})`);
    }
  } else {
    for (const axis of AXES) {
      const value = writes.get(axis);
      if (value !== undefined && value !== '0') spawn.set(`pos.${axis}`, value);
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
  return flat(unit, lower, { name, sample, candidates: count, rate, spawn, normalizeU });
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

function narrowBand(expr: Expr): { axis: string; center: Expr; width: number; inclusive: boolean } | undefined {
  if (expr.k !== 'bin' || (expr.op !== '<' && expr.op !== '<=') ||
      expr.a.k !== 'call' || expr.a.name !== 'abs' || expr.a.args.length !== 1) return;
  const diff = expr.a.args[0]!;
  const width = literal(expr.b);
  if (diff.k !== 'bin' || diff.op !== '-' || width === null || width <= 0) return;
  if (diff.a.k === 'id' && CARTESIAN.has(diff.a.name)) return { axis: diff.a.name, center: diff.b, width, inclusive: expr.op === '<=' };
  if (diff.b.k === 'id' && CARTESIAN.has(diff.b.name)) return { axis: diff.b.name, center: diff.a, width, inclusive: expr.op === '<=' };
  return;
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
  const bands = conjuncts(predicate[0].e).map(narrowBand);
  for (const band of bands) {
    if (!band || band.width >= step / 2) continue;
    const index = AXES.findIndex((axis) => axis === band.axis);
    const original = axes[index]!;
    const center = literal(band.center);
    if (center === null || original.count <= 1 || !Number.isSafeInteger(original.count)) continue;
    const nearest = Math.round((center - original.from) / step);
    if (nearest < 0 || nearest >= original.count) continue;
    const value = original.from + nearest * step;
    const distance = Math.abs(value - center);
    if (!(band.inclusive ? distance <= band.width : distance < band.width)) continue;
    if ([nearest - 1, nearest + 1].some((i) => i >= 0 && i < original.count &&
      Math.abs(original.from + i * step - center) <= band.width)) continue;
    axes[index] = { from: value, to: value, count: 1 };
  }
  const [x, y, z] = axes as [GridAxis, GridAxis, GridAxis];
  if (!allowSlices || x.count * z.count > 65_536 || y.count <= 1 || !Number.isSafeInteger(y.count)) return;
  for (const band of bands) {
    if (!band || band.axis !== 'y' || band.width >= step / 2) continue;
    const reads = new Set<string>();
    collectReadIds(band.center, reads);
    if (!reads.size || [...reads].some((name) => name !== 'x' && name !== 'z')) continue;

    // Verify that the height and reconstructed index stay finite across the slice.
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

function predicateFormula(unit: ConditionalUnit, lower: Lowering, program: Program, position: string): string | undefined {
  const reads = initialReads(unit, unit.color ?? WHITE);
  setPositionReads(reads, position);
  for (const name of readBeforeWrite(program)) {
    if (!CARTESIAN.has(name) && !POLAR.has(name)) {
      lower.note(DIAG.SAMPLE_STATE, 'conditional expression reads a value before writing it; each candidate starts with its own defaults');
    }
    if (!reads.has(name)) reads.set(name, '0');
  }
  let result: string | undefined;
  for (const [index, stmt] of program.entries()) {
    if (stmt.k === 'expr') {
      const text = lower.formula(stmt.e, reads, false, true);
      if (index === program.length - 1) result = text;
      continue;
    }
    const values = lower.assignment(stmt, reads);
    stmt.targets.forEach((target, i) => reads.set(target, lower.bind(target, values[i] ?? '0')));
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

  const slice = lower.options.mode === 'optimized' && (original <= nativeRate || staticDraw && composeScope)
    ? optimizeGrid(axes, unit.step, pred, sources([...pred, ...motionProgram]), !staticDraw || !composeScope)
    : undefined;
  const count = cells();
  if (!Number.isSafeInteger(count) || count > MAX_SAMPLES) return skip(unit, lower, DIAG.GRIDHUGE, `grid has ${count} candidates; limit is ${MAX_SAMPLES}`);
  if (count > 8192) lower.note(DIAG.GRIDBIG, `grid has ${count} candidates before filtering`, 'info');

  const name = `cb_cond_${lower.line}`;
  const useCompose = staticDraw && composeScope && count <= MAX_RATE && (unit.age ?? 0) >= 0;
  if (useCompose) {
    const raw = predicateFormula(unit, lower, pred, 'sample.pos');
    if (raw === undefined && pred.length > 0) return skip(unit, lower, DIAG.EXPR_PARSE, 'predicate does not yield a scalar result');
    const filter = raw === undefined ? undefined : composePredicate(raw, lower.lets);
    if (raw === undefined || filter !== undefined) {
      const where = filter === undefined ? '' : ` where (${filter})`;
      return staticCompose(unit, lower, name, `draw ${gridTokens(axes, unit.step)}${where} render points`);
    }
  }

  const spawn = new Map<string, string>();
  addHeaderColor(spawn, unit.color ?? WHITE);
  const filter = predicateFormula(unit, lower, pred, 'pos');
  if (filter === undefined && pred.length > 0) return skip(unit, lower, DIAG.EXPR_PARSE, 'predicate does not yield a scalar result');

  if (slice !== undefined) {
    const y = axes[1]!;
    const height = lower.formula(slice, new Map([['x', 'pos.x'], ['z', 'pos.z']]));
    const step = fmt(unit.step);
    const from = fmt(y.from);
    spawn.set('pos.y', `(${from} + clamp(floor((${height} - (${from})) / ${step} + 0.5), 0, ${y.count - 1}) * ${step})`);
    axes[1] = { from: 0, to: 0, count: 1 };
  }
  return flat(unit, lower, { name, sample: `sample ${gridTokens(axes, unit.step)}`, candidates: cells(), spawn, filter, groups });
}

export function emitParsedUnit(
  unit: ParsedUnit,
  line: number,
  diags: Diagnostic[],
  options: EmitOptions,
  random: RandomState,
): UnitEmit {
  const lower = new Lowering(line, diags, options, random);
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
  const start = diags.length;
  let result: UnitEmit;
  try {
    result = emitParsedUnit(unit, line, diags, options, random);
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
