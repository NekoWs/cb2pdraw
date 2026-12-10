/**
 * Codegen (spec docs/pdraw-target-spec.md §7): parse-shape units → /pdraw
 * emitter text, per-unit diagnostic comments, and deterministic output.
 *
 * Iron law A is enforced structurally: positional `t` binds to `cb_t`
 * (static parameter-sample time, §6.2/§7.2) while motion `t` binds to
 * `cb_mt` (per-tick motion time, §7.4) — the two never share a binding.
 * At speedStep === 1 the cb_mt timer retired as a separate state variable
 * (bit-equivalent to `particle.ageTicks`, benchmark §6) and motion `t`
 * binds there directly in both modes. Bare builtin aliases (i/n/u/age/
 * life/progress) resolve through NAMESPACE_FALLBACK in both modes instead
 * of bare engine passthrough (benchmark §6).
 *
 * This module is pure TypeScript (no Node APIs) and reusable by the future
 * static web UI.
 */

import { DIAG, type Diagnostic } from './diagnostics.js';
import { clampInt, fmt, identSafe } from './format.js';
import {
  COLOR_FIELDS,
  PASSTHROUGH_CALLS,
  collectIds,
  ExprParseError,
  hasNonsimplifiableCall,
  hasRandom,
  RECORD_ONLY_FIELDS,
  VELOCITY_FIELDS,
  flattenValues,
  parseExpression,
  scanWriteReadOrder,
  simplifyExpr,
  translateExpr,
  type Expr,
  type Program,
  type TranslateCtx,
} from './expr.js';
import type { ConditionalUnit, NormalUnit, ParsedUnit, ParameterUnit } from './commands.js';

// ---------------------------------------------------------------------------
// Options / result types
// ---------------------------------------------------------------------------

export interface EmitOptions {
  /** Deterministic base seed for random() translation (spec §6.2 rand salt). */
  seed: number;
  /** Hard cap for burst counts and stream totals (engine safety net). */
  maxEmissionRate: number;
  /** Hard cap for tick-stream max totals. */
  maxTick: number;
  /** "immortal" life approximation for age < 0 (spec §7.5). */
  maxLife: number;
  /** Emission strategy (benchmark §4): 'faithful' keeps the brute-force 3D
   *  sample grid; 'optimized' additionally collapses an explicit thin-surface
   *  predicate `abs(<axis> - f(<other axes>)) < eps` (eps ≤ step·0.55) onto a
   *  2D grid + exact birth-time `spawn { pos.<axis> = f(...) }` write. */
  mode?: 'faithful' | 'optimized';
}

export const DEFAULT_EMIT_OPTIONS: EmitOptions = {
  seed: 20240613,
  maxEmissionRate: 1_048_576,
  maxTick: 1_000_000,
  maxLife: 1_000_000,
  mode: 'faithful',
};

/** Per-file random() translation state (occurrence salt, spec §6.1). */
export interface RandomState {
  occ: number;
}

export function makeRandomState(): RandomState {
  return { occ: 0 };
}

export interface UnitEmit {
  /** Output lines (emitter block, passthrough line, or comment block). */
  lines: string[];
  /** Number of executable commands contributed (multi-line blocks: 1). */
  commands: number;
}

type EmitOutcome =
  | { kind: 'emit'; lines: string[]; commands: number }
  | { kind: 'skip'; reason: string };

/** One MCBS emitter phase (§7). */
interface Phase {
  header: string;
  body: string[];
}

// ---------------------------------------------------------------------------
// Constants (spec §7.3)
// ---------------------------------------------------------------------------

/** Conditional grid thresholds (spec §7.3 v1.3 — chunking retired: every
 *  conditional emits exactly ONE command; engine-native sampling enumerates). */
const GRID_WARN_CELLS = 8192;
const GRID_HARD_CELLS = 10_000_000;
/** Native `where`-culling cap for compose form A (composition selection
 *  limit, spec §7.3): G above this (but ≤ GRID_HARD_CELLS) → flat form B. */
const COMPOSE_CELLS_MAX = 1_048_576;

/** Engine (pdraw) inputs passed through verbatim when unbound (spec §6.2).
 *  NOTE: `initial` is NOT a standalone engine variable (Kotlin inputVectors:
 *  only `initial.pos` resolves); makeCtx binds it explicitly. */
const ENGINE_INPUTS = new Set(['i', 'dt', 'pos', 'color']);
/** Built-in/legacy names passed through verbatim with no warning (spec §6.1
 *  v1.3, verified against ParticleViewer `7a26b02` formula scope chain +
 *  ParticleDrawing `4dbb2a59`). Fixed constants and deprecated-but-accepted
 *  legacy bare reads; `__pd*` engine internals are prefix-matched in makeCtx.
 *  Member aliases (`math.pi`, `sample.*`, `time.*`, `particle.*`) need no
 *  entry: the MOD expression parser has no member/dotted nodes, so they can
 *  never arise from cb2pdraw sources. */
const BUILTIN_PASSTHROUGH = new Set([
  'PI', 'E', 'TAU', 'HALF_PI', 'QUARTER_PI', 'DEG2RAD', 'RAD2DEG',
  'true', 'false', 'undefined', 'this', 'when',
  'n', 'u', 't', 'age', 'life', 'progress', 'time',
]);
/** Namespace migration (benchmark §6, BOTH modes): bare builtin aliases read
 *  as the engine-owned field carrying the same value. Inserted in makeCtx
 *  BETWEEN statement binds and engine passthrough, so only PURE reads reach
 *  here — pre-bound user targets (Bug 2) and explicit caller binds (age/life/
 *  progress in the speed map, i/n/u in the form-A predicate binds) win
 *  first. `t` is deliberately absent: its binding is context-specific
 *  (cb_t static / cb_mt or particle.ageTicks motion) and always resolved by
 *  the caller's reads map. The aliases stay in BUILTIN_PASSTHROUGH (harmless
 *  final tier). Writes to these names still lower to cb_var_* slots via the
 *  statement branches — only reads migrate. */
const NAMESPACE_FALLBACK = new Map<string, string>([
  ['i', 'sample.index'],
  ['n', 'sample.count'],
  ['u', 'sample.u'],
  ['age', 'particle.ageTicks'],
  ['life', 'particle.lifeTicks'],
  ['progress', 'particle.progress'],
]);
const POS_FIELDS = new Set(['x', 'y', 'z']);
const POLAR_POS_FIELDS = new Set(['dis', 's1', 's2']);
const AXIS_NAMES = ['x', 'y', 'z'] as const;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Per-command "push once per code" guard for aggregated diagnostics. */
class DiagOnce {
  private readonly seen = new Set<string>();
  has(code: string): boolean {
    return this.seen.has(code);
  }
  add(code: string): void {
    this.seen.add(code);
  }
}

function pushDiag(
  diags: Diagnostic[],
  lineNo: number,
  code: string,
  severity: 'warning' | 'info',
  message: string,
): void {
  diags.push({ line: lineNo, code, severity, message });
}

function noteFlatten(
  notes: string[],
  lineNo: number,
  diags: Diagnostic[],
  once: DiagOnce,
): void {
  for (const note of notes) {
    if (note.startsWith('tuple arity mismatch')) {
      if (!once.has(DIAG.TUPLE_ARITY)) {
        once.add(DIAG.TUPLE_ARITY);
        pushDiag(diags, lineNo, DIAG.TUPLE_ARITY, 'warning', note);
      }
    } else if (!once.has(DIAG.BROADCAST)) {
      once.add(DIAG.BROADCAST);
      pushDiag(diags, lineNo, DIAG.BROADCAST, 'info', note);
    }
  }
}

/** Versioned derived let-name: `cb_<semantic>_<version>` (spec §6.2). */
function makeVarFactory(prefix: string): (semantic: string) => string {
  const counters = new Map<string, number>();
  return (semantic: string): string => {
    const key = identSafe(semantic);
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return `${prefix}_${key}_${n}`;
  };
}

/**
 * Particle id → pdraw texture reference lexeme (spec §3.2, verified against
 * ParticleViewer's texture-reference.ts):
 * - bare `[a-z0-9_.-]+` id → `particle:minecraft:<id>`
 * - `ns:path` → `particle:<ns>:<path>` passthrough (+ W-PID for non-minecraft)
 * - lexically invalid → `particledrawing:builtin/soft_dot` fallback (+ W-TEXTURE)
 */
const BARE_ID_RE = /^[a-z0-9_.-]+$/;
const NS_PATH_RE = /^([a-z0-9_.-]+):([a-z0-9_./-]+)$/;

export function particleRef(
  idRaw: string,
  lineNo: number,
  diags: Diagnostic[],
  once: DiagOnce,
): string {
  const id = idRaw.trim().toLowerCase();
  if (BARE_ID_RE.test(id)) return `particle:minecraft:${id}`;
  const m = NS_PATH_RE.exec(id);
  if (m && m[1] && m[2]) {
    const ns = m[1];
    if (ns !== 'minecraft' && !once.has(DIAG.PID)) {
      once.add(DIAG.PID);
      pushDiag(
        diags,
        lineNo,
        DIAG.PID,
        'warning',
        `non-minecraft particle namespace '${ns}' passed through (texture existence not verified)`,
      );
    }
    return `particle:${id}`;
  }
  if (!once.has(DIAG.TEXTURE)) {
    once.add(DIAG.TEXTURE);
    pushDiag(
      diags,
      lineNo,
      DIAG.TEXTURE,
      'warning',
      `particle id '${idRaw.trim()}' is not a valid pdraw texture reference; using builtin soft_dot fallback`,
    );
  }
  return 'particledrawing:builtin/soft_dot';
}

/** cpt clamp for `emit stream rate` (spec §2: 1..1024). */
function clampRate(
  cpt: number,
  lineNo: number,
  diags: Diagnostic[],
  once: DiagOnce,
): number {
  if (cpt < 1 || cpt > 1024) {
    if (!once.has(DIAG.COUNTCLAMP)) {
      once.add(DIAG.COUNTCLAMP);
      pushDiag(
        diags,
        lineNo,
        DIAG.COUNTCLAMP,
        'warning',
        `cpt=${fmt(cpt)} clamped to 1..1024`,
      );
    }
    return clampInt(cpt, 1, 1024);
  }
  return cpt;
}

/** `life <n> ticks;` lines per spec §7.5 (age semantics, clamped, diagnostics). */
function lifeLines(
  age: number | undefined,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  once: DiagOnce,
): string[] {
  if (age === undefined) {
    if (!once.has(DIAG.AGE0)) {
      once.add(DIAG.AGE0);
      pushDiag(diags, lineNo, DIAG.AGE0, 'warning', 'age omitted; pdraw default age used');
    }
    return [];
  }
  if (age > 0) return [`life ${Math.min(Math.floor(age), opts.maxLife)} ticks`];
  if (age < 0) {
    if (!once.has(DIAG.AGEINF)) {
      once.add(DIAG.AGEINF);
      pushDiag(
        diags,
        lineNo,
        DIAG.AGEINF,
        'warning',
        'age=-1 (immortal) approximated as very long life',
      );
    }
    return [`life ${opts.maxLife} ticks`];
  }
  if (!once.has(DIAG.AGE0)) {
    once.add(DIAG.AGE0);
    pushDiag(diags, lineNo, DIAG.AGE0, 'warning', 'age=0 → vanilla default age; life clause omitted');
  }
  return [];
}

/** Bare `life <n>` clause (no `ticks` keyword) for flat/compose contexts
 *  (spec §7.3/§7.5). share lifeLines semantics/diagnostics; null = omit.
 *  Flat `life <int>` and block `life <n> ticks` share the same age mapping
 *  (§7.5), so the three outcomes (omitted / N / maxLife) stay identical. */
function flatLife(
  age: number | undefined,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  once: DiagOnce,
): string | null {
  if (age === undefined) {
    if (!once.has(DIAG.AGE0)) {
      once.add(DIAG.AGE0);
      pushDiag(diags, lineNo, DIAG.AGE0, 'warning', 'age omitted; pdraw default age used');
    }
    return null;
  }
  if (age > 0) return `life ${Math.min(Math.floor(age), opts.maxLife)}`;
  if (age < 0) {
    if (!once.has(DIAG.AGEINF)) {
      once.add(DIAG.AGEINF);
      pushDiag(
        diags,
        lineNo,
        DIAG.AGEINF,
        'warning',
        'age=-1 (immortal) approximated as very long life',
      );
    }
    return `life ${opts.maxLife}`;
  }
  if (!once.has(DIAG.AGE0)) {
    once.add(DIAG.AGE0);
    pushDiag(diags, lineNo, DIAG.AGE0, 'warning', 'age=0 → vanilla default age; life clause omitted');
  }
  return null;
}

/** look-phase body (spec §7.1/§7.2 template): texture, color, alpha, glow. */
function lookBody(
  particle: string,
  color?: [number, number, number, number],
): string[] {
  const lines = [`texture ${particle}`];
  if (color !== undefined) {
    lines.push(`color = rgb(${fmt(color[0])}, ${fmt(color[1])}, ${fmt(color[2])})`);
    lines.push(`alpha = ${fmt(color[3])}`);
  }
  lines.push('glow none');
  return lines;
}

/**
 * Assemble one MCBS emitter block (spec §7.1, v1.2 probe-validated shape):
 * header `... {`; every statement line ends `;`; every line except the final
 * one carries exactly one trailing ` \` (the validator joins continuation
 * lines with a space); the final line is a bare `}` — no semicolon, no
 * continuation (`};` there triggers issue.unexpected).
 */
function assembleEmitter(
  name: string,
  posTokens: [string, string, string],
  topLevel: string[],
  phases: Phase[],
): string[] {
  const nonEmpty = phases.filter((p) => p.body.length > 0);
  const stmt = (l: string): string =>
    l.endsWith(';') || l.endsWith('{') || l.endsWith('}') ? l : `${l};`;
  const bodyLines: string[] = [
    `pdraw particle emitter ${name} at ${posTokens[0]} ${posTokens[1]} ${posTokens[2]} {`,
  ];
  for (const l of topLevel) bodyLines.push(stmt(l));
  for (const phase of nonEmpty) {
    bodyLines.push(`${phase.header} {`);
    for (const l of phase.body) bodyLines.push(stmt(l));
    bodyLines.push('};');
  }
  bodyLines.push('}');
  return bodyLines.map((line, i) =>
    i === bodyLines.length - 1 ? line : `${line} \\`,
  );
}

// ---------------------------------------------------------------------------
// Translate contexts (spec §6.2)
// ---------------------------------------------------------------------------

function makeCtx(
  reads: Map<string, string>,
  lineNo: number,
  once: DiagOnce,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): TranslateCtx {
  return {
    bind: (name: string): string | undefined => {
      const bound = reads.get(name);
      if (bound !== undefined) return bound;
      // Namespace migration (benchmark §6): bare aliases resolve to their
      // engine-owned fields (i → sample.index, n/u → sample.count/u,
      // age/life/progress → particle.*). Only pure reads get here.
      const ns = NAMESPACE_FALLBACK.get(name);
      if (ns !== undefined) return ns;
      // Bare `initial` is a vec3 group name, not a variable (Kotlin
      // inputVectors); bind it to its position component (spec §6.2).
      if (name === 'initial') return 'initial.pos';
      if (ENGINE_INPUTS.has(name)) return name;
      // Built-in/legacy passthrough (spec §6.1 v1.3): no binding, no warning,
      // verbatim output. Only reached without a more specific binding above
      // (§6.2 field table and §6.3 statement-table bindings win first).
      if (name.startsWith('__pd') || BUILTIN_PASSTHROUGH.has(name)) return name;
      return undefined;
    },
    unknownId: (name: string): void => {
      // v1.3: warn once per NAME per command (spec §6.1/§8). Identifier reads
      // degrade to compile-time `0` in translateExpr; unknown function calls
      // are still emitted verbatim (spec §11-D12) — the message distinguishes.
      const key = `${DIAG.UNKNOWN_ID}|${name}`;
      if (once.has(key)) return;
      once.add(key);
      const msg = name.endsWith('()')
        ? `unknown function '${name}' emitted verbatim (engine may reject)`
        : `unknown identifier '${name}' has no binding in target scope; emitted as 0`;
      pushDiag(diags, lineNo, DIAG.UNKNOWN_ID, 'warning', msg);
    },
    random: (): string => {
      randomState.occ += 1;
      if (randomState.occ === 1) {
        pushDiag(
          diags,
          lineNo,
          DIAG.RANDOM,
          'info',
          'random() usage seeded deterministically (once per file)',
        );
      }
      return `rand((sample.index) * 7919 + ${opts.seed + randomState.occ})`;
    },
  };
}

// ---------------------------------------------------------------------------
// Static-position program translation (spec §6.2/§6.3/§7.2)
// ---------------------------------------------------------------------------

interface StaticTranslateArgs {
  program: Program;
  polar: boolean;
  rgba: boolean;
  /** Read environment; mutated in place with versioned bindings (§6.3). */
  reads: Map<string, string>;
  /** Emitted `let ...;` init lines (§6.3 parallel-assignment translation). */
  initLines: string[];
  lineNo: number;
  diags: Diagnostic[];
  opts: EmitOptions;
  randomState: RandomState;
  once: DiagOnce;
}

interface StaticTranslateResult {
  wrotePos: boolean;
  wrotePolar: boolean;
  /** True when a non-rgba family saw color writes (→ W-RGBA-IGNORED). */
  colorWritten: boolean;
  /** cr/cg/cb/alpha → bound read strings (let name or compile-time const). */
  colorConst: Map<string, string>;
}

function translateStaticProgram(args: StaticTranslateArgs): StaticTranslateResult {
  const { program, polar, rgba, reads, initLines, lineNo, diags, opts, randomState, once } = args;
  const ctx = makeCtx(reads, lineNo, once, diags, opts, randomState);
  const factory = makeVarFactory('cb');
  // User-local variables lower to versioned `cb_var_<name>_<ver>` lets
  // (spec §6.1/§6.3 v1.3) — includes reserved builtin names (the engine
  // rejects `let` over builtin constant names, so `PI=3` lowers too).
  const userFactory = makeVarFactory('cb_var');
  let wrotePos = false;
  let wrotePolar = false;
  let colorWritten = false;
  const colorConst = new Map<string, string>();

  // Bug 2 (benchmark §6, BOTH modes): pre-bind user targets whose first read
  // comes at or before their first write to a seeded cb_var_* slot — the
  // early read must resolve to 0 (MOD unwritten-field default), not to an
  // engine-input passthrough (`i` → sample index, `dt`, ...) or the bare-
  // name namespace fallback. Targets already bound in `reads` (fields) and
  // engine-owned names stay off the user path. Pre-bound targets are always
  // in everRead, so optimized dead-state elimination never prunes them.
  const staticPrebound = new Set<string>();
  const staticSkip = new Set(['dt', 'pos', 'color', 'initial', 'time']);
  const staticScan = scanWriteReadOrder(program);
  for (const [target, wIdx] of staticScan.firstWrite) {
    const rIdx = staticScan.firstRead.get(target);
    if (rIdx === undefined || rIdx > wIdx) continue;
    if (reads.has(target) || staticSkip.has(target)) continue;
    const slot = userFactory(target);
    staticPrebound.add(target);
    reads.set(target, slot);
    initLines.push(`let ${slot} = 0;`);
  }

  for (const stmt of program) {
    const stmtWrites = new Map<string, string>();
    if (stmt.k === 'expr') {
      translateExpr(stmt.e, ctx);
    } else {
      const { values, notes } = flattenValues(stmt.values, stmt.targets.length);
      noteFlatten(notes, lineNo, diags, once);
      const rhsList = values.map((v) => translateExpr(v, ctx));
      stmt.targets.forEach((target, i) => {
        const rhs = rhsList[i] ?? '0';
        const posList = polar ? POLAR_POS_FIELDS : POS_FIELDS;
        if (posList.has(target)) {
          const name = factory(target);
          initLines.push(`let ${name} = ${rhs};`);
          stmtWrites.set(target, name);
          if (polar) wrotePolar = true;
          else wrotePos = true;
        } else if (COLOR_FIELDS.has(target)) {
          if (rgba) {
            const name = factory(target);
            initLines.push(`let ${name} = ${rhs};`);
            stmtWrites.set(target, name);
            colorConst.set(target, name);
          } else {
            // Non-rgba family: header color wins; record for W-RGBA-IGNORED.
            colorWritten = true;
          }
        } else if (
          RECORD_ONLY_FIELDS.has(target) ||
          VELOCITY_FIELDS.has(target) ||
          target === 'destroy'
        ) {
          // Static context produces no motion/visibility: record + ignore.
          if (!once.has(DIAG.REC_FIELD)) {
            once.add(DIAG.REC_FIELD);
            pushDiag(
              diags,
              lineNo,
              DIAG.REC_FIELD,
              'info',
              `record-only write to '${target}' ignored (static context)`,
            );
          }
        } else if (target === 't') {
          if (!once.has(DIAG.RO_T)) {
            once.add(DIAG.RO_T);
            pushDiag(
              diags,
              lineNo,
              DIAG.RO_T,
              'warning',
              "write to read-only 't' ignored (cb_t is the parameter sample time)",
            );
          }
        } else {
          // User-local variable (spec §6.1/§6.3 v1.3): lower to a versioned
          // init `let` — no warning, reserved names included. Later reads in
          // this program bind to the generated name via stmtWrites below.
          //
          // Bug 2 (BOTH modes): a pre-bound target (first read at/before
          // first write) keeps its pre-seeded slot — the seed
          // `let slot = 0;` is already in initLines and pre-write reads
          // resolved to the slot. Subsequent writes allocate the NEXT
          // versioned `let` (spec §6.1/§6.3), never a bare reassignment:
          // the emitter block grammar accepts only `let` declarations and
          // visual-output writes inside `init {}` (ParticleViewer
          // emitter-block.ts issue.output rejects bare `slot = rhs;`).
          // Bug 3 (optimized only): dead-state elimination drops slots for
          // targets never read anywhere in the program; a constant RHS
          // inlines the literal into later reads instead of keeping state.
          const optimized = opts.mode === 'optimized';
          if (staticPrebound.has(target)) {
            if (optimized && isConstantRhs(rhs)) {
              // Seeded slot keeps 0 for the already-translated pre-write
              // reads; later reads inline the literal via stmtWrites.
              stmtWrites.set(target, rhs);
            } else {
              const name = userFactory(target);
              initLines.push(`let ${name} = ${rhs};`);
              stmtWrites.set(target, name);
            }
          } else if (optimized && !staticScan.everRead.has(target)) {
            // Dead write: no slot, no init line (whole-program scan).
            stmtWrites.set(target, rhs);
          } else {
            const name = userFactory(target);
            initLines.push(`let ${name} = ${rhs};`);
            stmtWrites.set(target, name);
          }
        }
      });
    }
    // Post-statement binding: later reads see the new version (§6.3).
    for (const [k, v] of stmtWrites) reads.set(k, v);
  }

  return { wrotePos, wrotePolar, colorWritten, colorConst };
}

// ---------------------------------------------------------------------------
// Speed-expression chain translation (spec §6.2 dynamic / §7.4)
// ---------------------------------------------------------------------------

interface SpeedChainInput {
  lineNo: number;
  /** customMove speedExpression program; null when absent. */
  program: Program | null;
  /** Constant velocity3 seed (header argument). */
  speed: [number, number, number];
  speedStep: number;
  /** Pre-formatted read bindings for cr/cg/cb/alpha (§6.2). */
  initColorReads: [string, string, string, string];
  diags: Diagnostic[];
  opts: EmitOptions;
  randomState: RandomState;
  once: DiagOnce;
  /** Read overrides computed from static writes (parameter family). */
  readOverrides?: Map<string, string>;
}

interface SpeedChainResult {
  stateLines: string[];
  tickLines: string[];
  frameLines: string[];
}

function translateSpeedChain(input: SpeedChainInput): SpeedChainResult {
  const { lineNo, program, speed, speedStep, initColorReads, diags, opts, randomState, once } = input;
  const reads = new Map<string, string>([
    // Iron law A: motion `t` → cb_mt (never cb_t) — except at speedStep === 1,
    // where the retired timer is bit-equivalent to `particle.ageTicks`
    // (benchmark §6, BOTH modes); cb_mt is then not seeded or advanced.
    ['t', speedStep === 1 ? 'particle.ageTicks' : 'cb_mt'],
    // §6.2 dynamic read bindings (v1.3.4 motion model): x/y/z are
    // command-origin-local coordinates — the same frame as form B grid
    // offsets and the pd `doc/emitter-block.md` frame example. The old
    // `(pos - initial.pos)` binding is identically 0 at spawn (Kotlin grabs
    // `initialPosition` AFTER the init writes, RecipeRuntime L530), which
    // killed the velocity chain — filmstrip-verified.
    ['x', 'pos.x'],
    ['y', 'pos.y'],
    ['z', 'pos.z'],
    // Canonical distance: sqrt(pow(...)+pow(...)+pow(...)) — `length(vec)` is
    // web-only and fails the Kotlin engine (spec §6.2, §11-D12).
    ['dis', 'sqrt(pow(pos.x, 2) + pow(pos.y, 2) + pow(pos.z, 2))'],
    ['s1', 'atan2(pos.z, pos.x)'],
    ['s2', 'atan2(pos.y, sqrt(pow(pos.x, 2) + pow(pos.z, 2)))'],
    // MOD first-tick spawn offsets (spec §2.5/§6.2): customMove captures
    // dx/dy/dz as spawn-minus-center once at generation. In this local frame
    // (same anchoring as x/y/z above) that equals per-particle initial.pos.*,
    // a constant. Radial ring formulas (`vy=f(sqrt(dx^2+dz^2)-k*t)`) need
    // exactly this per-particle distance — binding 0 here collapses the wave
    // to one global curve (user-reported, failing-conditional line).
    ['dx', 'initial.pos.x'],
    ['dy', 'initial.pos.y'],
    ['dz', 'initial.pos.z'],
    // Same snapshot rule for the initial spherical triple: ddis/ds1/ds2 are
    // the spawn polar reads (CB wiki variable table: 「初始球坐标,只读副本」,
    // cross-tick constant).
    [
      'ddis',
      'sqrt(pow(initial.pos.x, 2) + pow(initial.pos.y, 2) + pow(initial.pos.z, 2))',
    ],
    ['ds1', 'atan2(initial.pos.z, initial.pos.x)'],
    ['ds2', 'atan2(initial.pos.y, sqrt(pow(initial.pos.x, 2) + pow(initial.pos.z, 2)))'],
    ['cx', '0'],
    ['cy', '0'],
    ['cz', '0'],
    ['cr', initColorReads[0]],
    ['cg', initColorReads[1]],
    ['cb', initColorReads[2]],
    ['alpha', initColorReads[3]],
    // vx/vy/vz read the current velocity store — cb_v* state variables
    // (pre-update value, parallel assignment). Block emitters have NO
    // velocity write channel at all: tick may only write state variables
    // and frame only pos/color/scale (ParticleViewer `emitter-block.ts`
    // L21/L71/L74; Kotlin `RecipeExpressions.kt` L123) — the validator
    // rejects `velocity.x` writes (filmstrip-verified, spec §6.2/§11-D11).
    // Form B keeps the same cb_v* store (§7.3).
    ['vx', 'cb_vx'],
    ['vy', 'cb_vy'],
    ['vz', 'cb_vz'],
    ['destroy', '0'],
    // Namespace migration (benchmark §6, BOTH modes): age/life read the
    // particle-owned tick counters instead of bare builtin aliases.
    ['age', 'particle.ageTicks'],
    ['life', 'particle.lifeTicks'],
  ]);
  if (input.readOverrides) {
    for (const [k, v] of input.readOverrides) reads.set(k, v);
  }
  const ctx = makeCtx(reads, lineNo, once, diags, opts, randomState);

  const writesV = new Map<string, string>(); // velocity target → translated rhs
  const colorWrites = new Map<string, string>();
  // User-local variables (spec §6.1/§6.3 v1.3): state variables of this
  // context. Folded to the FINAL write per target like velocity keys; seeded
  // 0 in state so first-tick reads resolve (mirrors form B's `with variable`
  // seeds, §7.3). unwritten = MOD field default 0, so the seed is exact.
  const userNames = new Map<string, string>(); // target → cb_var name
  const writesU = new Map<string, string>(); // target → final rhs
  let destroyWrite: string | null = null;
  const recFields = new Set<string>();
  const userFactory = makeVarFactory('cb_var');

  const hasProgram = program !== null;
  const hasSpeed = speed[0] !== 0 || speed[1] !== 0 || speed[2] !== 0;

  // Bug 2 (benchmark §6, BOTH modes): pre-bind user targets whose first read
  // comes at or before their first write to a seeded cb_var_* slot, so
  // pre-write reads resolve to 0 (MOD unwritten-field default) instead of an
  // engine-input passthrough or the bare-name fallback. `reads.set` makes the
  // pre-write read bind to the slot (makeCtx consults `reads` first); filling
  // `userNames` lets the seed loop below emit the `= 0` state seeds
  // automatically and the walk branch reuses the slot.
  const speedPrebound = new Set<string>();
  const speedSkip = new Set(['dt', 'pos', 'color', 'initial', 'time']);
  const speedScan = scanWriteReadOrder(program);
  for (const [target, wIdx] of speedScan.firstWrite) {
    const rIdx = speedScan.firstRead.get(target);
    if (rIdx === undefined || rIdx > wIdx) continue;
    if (reads.has(target) || speedSkip.has(target)) continue;
    const slot = userFactory(target);
    speedPrebound.add(target);
    userNames.set(target, slot);
    reads.set(target, slot);
  }

  if (hasProgram) {
    for (const stmt of program) {
      const stmtWrites = new Map<string, string>();
      if (stmt.k === 'expr') {
        translateExpr(stmt.e, ctx);
      } else {
        const { values, notes } = flattenValues(stmt.values, stmt.targets.length);
        noteFlatten(notes, lineNo, diags, once);
        const rhsList = values.map((v) => translateExpr(v, ctx));
        stmt.targets.forEach((target, i) => {
          const rhs = rhsList[i] ?? '0';
          if (VELOCITY_FIELDS.has(target)) {
            writesV.set(target, rhs);
            stmtWrites.set(target, rhs);
          } else if (COLOR_FIELDS.has(target)) {
            colorWrites.set(target, rhs);
            stmtWrites.set(target, rhs);
          } else if (target === 'destroy') {
            destroyWrite = rhs;
            stmtWrites.set(target, rhs);
            if (!once.has(DIAG.DESTROY)) {
              once.add(DIAG.DESTROY);
              pushDiag(
                diags,
                lineNo,
                DIAG.DESTROY,
                'warning',
                'destroy write approximated as scale=0 in frame phase (particles are not removed)',
              );
            }
          } else if (target === 't') {
            if (!once.has(DIAG.RO_T)) {
              once.add(DIAG.RO_T);
              pushDiag(
                diags,
                lineNo,
                DIAG.RO_T,
                'warning',
                "write to read-only 't' ignored; cb_mt resets each command run",
              );
            }
          } else if (RECORD_ONLY_FIELDS.has(target)) {
            recFields.add(target);
          } else {
            // User-local variable (spec §6.1/§6.3 v1.3): lower to a state
            // variable — folded to the final write, seeded 0 above/below.
            // Reserved builtin names lower too (no warning, §6.1).
            //
            // Bug 2 (BOTH modes): a pre-bound target (first read at/before
            // first write) reuses its pre-seeded slot from userNames, so
            // pre-write reads resolve and the tick line reassigns it every
            // tick (sequential re-execution semantics).
            // Bug 3 (optimized only): dead-state elimination drops writes
            // whose target is never read anywhere; a constant RHS inlines
            // the literal into later reads instead of allocating state.
            // Pre-bound targets keep slot + per-tick reassignment even for
            // constant RHS — pre-write reads must observe the written value
            // from the next tick (matches faithful semantics).
            const optimized = opts.mode === 'optimized';
            const prebound = speedPrebound.has(target);
            if (optimized && !prebound && !speedScan.everRead.has(target)) {
              // Dead write: no state, no seed, no tick line.
              stmtWrites.set(target, rhs);
            } else if (optimized && !prebound && isConstantRhs(rhs)) {
              // Constant fold: later reads inline the literal via stmtWrites;
              // no writesU entry → no tick line, no state allocation.
              stmtWrites.set(target, rhs);
            } else {
              if (!userNames.has(target)) userNames.set(target, userFactory(target));
              writesU.set(target, rhs);
              stmtWrites.set(target, userNames.get(target) ?? target);
            }
          }
        });
      }
      // Post-statement: later reads inline the new binding (§6.3).
      for (const [k, v] of stmtWrites) reads.set(k, v);
    }
  }

  if (recFields.size > 0 && !once.has(DIAG.REC_FIELD)) {
    once.add(DIAG.REC_FIELD);
    pushDiag(
      diags,
      lineNo,
      DIAG.REC_FIELD,
      'info',
      `record-only writes ignored (no motion effect): ${[...recFields].join(', ')}`,
    );
  }

  // state (v1.3.4 revised): block emitters have no engine velocity
  // registers to write — motion runs entirely on STATE: cb_v* velocity
  // store + cb_d* position-delta accumulators (tick integrates per tick,
  // frame mirrors the absolute pos per render; pd `doc/emitter-block.md`
  // orbit example). tick/frame write targets must be pre-declared here or
  // the validator fails with issue.output.
  const stateGate = hasProgram || hasSpeed;
  const motionGate = writesV.size > 0 || (!hasProgram && hasSpeed);
  const stateLines: string[] = [];
  if (stateGate) {
    // Velocity-store seeds: E may read vx/vy/vz before writing them;
    // unwritten = MOD field default 0, so the seed is exact.
    if (hasProgram) stateLines.push('cb_vx = 0', 'cb_vy = 0', 'cb_vz = 0');
    // Delta accumulators: cb_d = 0 at spawn → frame pos = initial, no flash.
    if (motionGate) stateLines.push('cb_dx = 0', 'cb_dy = 0', 'cb_dz = 0');
    // User-local seeds (spec §6.3 v1.3): declare every cb_var written in tick
    // so first-tick reads resolve inside the state scope (unwritten = MOD
    // field default 0, so the seed is exact).
    for (const name of userNames.values()) stateLines.push(`${name} = 0`);
    // cb_mt retired at speedStep === 1 (bit-equivalent to particle.ageTicks).
    if (hasProgram && speedStep !== 1) stateLines.push('cb_mt = 0');
  }

  // tick (v1.3.4 revised): per-axis PAIRS in x,y,z order — E-written axes
  // commit the folded FINAL rhs to the cb_v* store, then integrate
  // `cb_dX = cb_dX + <same folded rhs>`. The integration INLINES the rhs
  // TEXT (not the cb_vX variable): tick writes are parallel — every rhs
  // reads pre-update state, so reading the variable would lag one tick;
  // inlining = current-tick velocity, matching MOD move→integrate order
  // and the flat form's applyWrites→integrate path. Unwritten axes
  // integrate the constant seed (program present → 0, MOD customMove
  // nanToZero semantics; absent → speed3 per axis). User-local writes
  // follow, then the cb_mt advance last (E reads ran against the tick-entry
  // state). Spec §6.2/§7.4.
  const tickLines: string[] = [];
  if (stateGate) {
    if (motionGate) {
      for (const [a, axis] of ['vx', 'vy', 'vz'].entries()) {
        const folded = writesV.get(axis);
        const seed = hasProgram ? 0 : (speed[a] ?? 0);
        const rhs = folded ?? (Number.isFinite(seed) ? fmt(seed) : '0');
        if (folded !== undefined) tickLines.push(`cb_${axis} = ${rhs}`);
        const d = `cb_d${axis.slice(1)}`;
        tickLines.push(`${d} = ${d} + ${rhs}`);
      }
    }
    for (const [target, rhs] of writesU) {
      tickLines.push(`${userNames.get(target) ?? target} = ${rhs}`);
    }
    if (hasProgram && speedStep !== 1) tickLines.push(`cb_mt = cb_mt + ${fmt(speedStep)}`);
  }

  // frame (v1.3.4 revised): absolute-position mirror lines FIRST when the
  // chain moves — `pos.X = initial.pos.X + cb_dX` per axis. `initial` is
  // captured AFTER the init writes (Kotlin RecipeRuntime L530 / web
  // emission.ts L549), so spawn is exact: cb_d = 0 → pos = initial, no
  // flash. frame reads state without advancing the sim (doc/emitter-block.md
  // L29), so position accrues per tick while rendering only mirrors it —
  // frame-rate independent. Committed color + destroy scaling follow; the
  // caller skips the section when empty (spec §7.4).
  const frameLines: string[] = [];
  if (motionGate) {
    frameLines.push('pos.x = initial.pos.x + cb_dx');
    frameLines.push('pos.y = initial.pos.y + cb_dy');
    frameLines.push('pos.z = initial.pos.z + cb_dz');
  }
  if (colorWrites.size > 0) {
    const cr = colorWrites.get('cr') ?? initColorReads[0];
    const cg = colorWrites.get('cg') ?? initColorReads[1];
    const cb = colorWrites.get('cb') ?? initColorReads[2];
    const alpha = colorWrites.get('alpha') ?? initColorReads[3];
    frameLines.push(`color = rgb(${cr}, ${cg}, ${cb})`);
    frameLines.push(`color.a = ${alpha}`);
  }
  if (destroyWrite !== null) {
    frameLines.push(`scale = (((${destroyWrite}) != 0) ? 0 : 1)`);
  }

  return { stateLines, tickLines, frameLines };
}

// ---------------------------------------------------------------------------
// Per-family emitters (spec §7.1–§7.3)
// ---------------------------------------------------------------------------

/** Gaussian offset lets per spec §7.1 (salt = axis index; std==0 → literal 0). */
function gaussInitLines(unit: NormalUnit): string[] {
  const stds: [number, number, number] = unit.range;
  const lets: string[] = [];
  const comps: string[] = [];
  stds.forEach((std, idx) => {
    if (std === 0) {
      comps.push('0');
      return;
    }
    const salt = idx + 1;
    const name = `cb_o${AXIS_NAMES[idx]}`;
    comps.push(name);
    lets.push(
      `let ${name} = sqrt(-2 * ln(rand((sample.index) * 7919 + ${salt}) + 1e-12)) * cos(2 * PI * rand((sample.index) * 7919 + ${salt + 1})) * ${fmt(std)};`,
    );
  });
  // Componentwise pos writes (spec §7.1/§11-D13, probe-validated in init and
  // frame): always three lines; std==0 axes write the constant 0.
  stds.forEach((_std, idx) => {
    const axis = AXIS_NAMES[idx];
    lets.push(`pos.${axis} = pos.${axis} + ${comps[idx]};`);
  });
  return lets;
}

function emitNormal(
  unit: NormalUnit,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): EmitOutcome {
  const once = new DiagOnce();
  if (unit.count <= 0) {
    pushDiag(diags, lineNo, DIAG.COUNT0, 'warning', 'count=0; command skipped');
    return { kind: 'skip', reason: 'count <= 0 (W-COUNT0)' };
  }
  let count = unit.count;
  if (count > opts.maxEmissionRate) {
    count = opts.maxEmissionRate;
    pushDiag(
      diags,
      lineNo,
      DIAG.COUNTCLAMP,
      'warning',
      `count=${fmt(unit.count)} clamped to ${fmt(count)}`,
    );
  }
  const particle = particleRef(unit.particle, lineNo, diags, once);
  const program = unit.expression ? parseExpression(unit.expression) : null;
  const speedRes = translateSpeedChain({
    lineNo,
    program,
    speed: unit.speed ?? [0, 0, 0],
    speedStep: unit.speedStep ?? 1,
    initColorReads: unit.color
      ? (unit.color.map((c) => fmt(c)) as [string, string, string, string])
      : ['1', '1', '1', '1'],
    diags,
    opts,
    randomState,
    once,
  });
  const life = lifeLines(unit.age, lineNo, diags, opts, once);
  const phases: Phase[] = [
    { header: 'init', body: gaussInitLines(unit) },
  ];
  if (speedRes.stateLines.length > 0) phases.push({ header: 'state', body: speedRes.stateLines });
  if (speedRes.tickLines.length > 0) phases.push({ header: 'tick', body: speedRes.tickLines });
  if (speedRes.frameLines.length > 0) phases.push({ header: 'frame', body: speedRes.frameLines });
  phases.push({ header: 'look', body: lookBody(particle, unit.color ?? [1, 1, 1, 1]) });
  const lines = assembleEmitter(
    `cb_normal_${lineNo}`,
    unit.posTokens,
    [`emit burst count ${count}`, ...life],
    phases,
  );
  return { kind: 'emit', lines, commands: 1 };
}

function emitParameter(
  unit: ParameterUnit,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): EmitOutcome {
  const once = new DiagOnce();
  if (unit.step <= 0) {
    pushDiag(diags, lineNo, DIAG.NSTEP, 'warning', `step=${fmt(unit.step)} <= 0; command skipped`);
    return { kind: 'skip', reason: 'step <= 0 (W-NSTEP)' };
  }
  if (unit.end < unit.begin) {
    pushDiag(
      diags,
      lineNo,
      DIAG.REVERSE,
      'warning',
      `end=${fmt(unit.end)} < begin=${fmt(unit.begin)}; command skipped`,
    );
    return { kind: 'skip', reason: 'end < begin (W-REVERSE)' };
  }
  const polar = unit.family.includes('polar');
  const rgba = unit.family.startsWith('rgba');
  let n = Math.max(1, Math.floor((unit.end - unit.begin) / unit.step + 1e-9) + 1);
  const cap = unit.tick ? Math.min(opts.maxEmissionRate, opts.maxTick) : opts.maxEmissionRate;
  if (n > cap) {
    pushDiag(
      diags,
      lineNo,
      DIAG.COUNTCLAMP,
      'warning',
      `sample count ${fmt(n)} clamped to ${fmt(cap)}`,
    );
    n = cap;
  }
  const particle = particleRef(unit.particle, lineNo, diags, once);
  const baseColor: [number, number, number, number] = rgba
    ? [1, 1, 1, 1]
    : (unit.color ?? [1, 1, 1, 1]);

  // Static read environment (spec §6.2 static table).
  const reads = new Map<string, string>([
    // Iron law A: positional `t` → cb_t (never cb_mt).
    ['t', 'cb_t'],
    ['x', '0'],
    ['y', '0'],
    ['z', '0'],
    ['dis', '0'],
    ['s1', '0'],
    ['s2', '0'],
    ['dx', '0'],
    ['dy', '0'],
    ['dz', '0'],
    ['ddis', '0'],
    ['ds1', '0'],
    ['ds2', '0'],
    ['cx', '0'],
    ['cy', '0'],
    ['cz', '0'],
    ['cr', fmt(baseColor[0])],
    ['cg', fmt(baseColor[1])],
    ['cb', fmt(baseColor[2])],
    ['alpha', fmt(baseColor[3])],
    ['vx', '0'],
    ['vy', '0'],
    ['vz', '0'],
    ['destroy', '0'],
    ['age', fmt(unit.age ?? 0)],
    ['life', 'life'],
  ]);

  const initLines: string[] = [`let cb_t = ${fmt(unit.begin)} + ${fmt(unit.step)} * sample.index;`];
  let wrotePos = false;
  let wrotePolar = false;
  let colorWritten = false;
  let colorConst = new Map<string, string>();
  if (unit.paramExpr !== undefined) {
    const program = parseExpression(unit.paramExpr);
    const res = translateStaticProgram({
      program,
      polar,
      rgba,
      reads,
      initLines,
      lineNo,
      diags,
      opts,
      randomState,
      once,
    });
    wrotePos = res.wrotePos;
    wrotePolar = res.wrotePolar;
    colorWritten = res.colorWritten;
    colorConst = res.colorConst;
  }

  // W-NOPOS: parameter expression never writes position fields (info).
  if (!polar && !wrotePos) {
    pushDiag(
      diags,
      lineNo,
      DIAG.NOPOS,
      'info',
      'no position field written by parameter expression; particles stay at emitter origin',
    );
  }
  if (polar && !wrotePolar) {
    pushDiag(
      diags,
      lineNo,
      DIAG.NOPOS,
      'info',
      'no polar position field written by parameter expression; particles stay at emitter origin',
    );
  }

  // Position line (§7.2): cartesian or polar reconstruction. Componentwise
  // pos writes (spec §11-D13, probe-validated).
  if (!polar && wrotePos) {
    for (const axis of AXIS_NAMES) {
      initLines.push(`pos.${axis} = pos.${axis} + (${reads.get(axis) ?? '0'});`);
    }
  }
  if (polar && wrotePolar) {
    const d = reads.get('dis') ?? '0';
    const s1 = reads.get('s1') ?? '0';
    const s2 = reads.get('s2') ?? '0';
    initLines.push(`pos.x = pos.x + ((${d}) * cos(${s2}) * cos(${s1}));`);
    initLines.push(`pos.y = pos.y + ((${d}) * sin(${s2}));`);
    initLines.push(`pos.z = pos.z + ((${d}) * cos(${s2}) * sin(${s1}));`);
  }

  // rgba families drive color entirely through the expression (init lines).
  if (rgba) {
    initLines.push(
      `color = rgb(${reads.get('cr') ?? '1'}, ${reads.get('cg') ?? '1'}, ${reads.get('cb') ?? '1'});`,
    );
    initLines.push(`color.a = ${reads.get('alpha') ?? '1'};`);
  } else if (colorWritten && !once.has(DIAG.RGBA_IGNORED)) {
    once.add(DIAG.RGBA_IGNORED);
    pushDiag(
      diags,
      lineNo,
      DIAG.RGBA_IGNORED,
      'info',
      'color writes in parameter expression ignored for non-rgba family (header color used)',
    );
  }

  // initColor for speed-expr reads: expression-written components win.
  const initColorReads: [string, string, string, string] = [
    colorConst.get('cr') ?? fmt(baseColor[0]),
    colorConst.get('cg') ?? fmt(baseColor[1]),
    colorConst.get('cb') ?? fmt(baseColor[2]),
    colorConst.get('alpha') ?? fmt(baseColor[3]),
  ];
  const readOverrides = new Map<string, string>();
  if (!polar && wrotePos) {
    readOverrides.set('dx', reads.get('x') ?? '0');
    readOverrides.set('dy', reads.get('y') ?? '0');
    readOverrides.set('dz', reads.get('z') ?? '0');
  }
  if (polar && wrotePolar) {
    readOverrides.set('ddis', reads.get('dis') ?? '0');
    readOverrides.set('ds1', reads.get('s1') ?? '0');
    readOverrides.set('ds2', reads.get('s2') ?? '0');
  }
  const speedRes = translateSpeedChain({
    lineNo,
    program: unit.expression ? parseExpression(unit.expression) : null,
    speed: unit.speed ?? [0, 0, 0],
    speedStep: unit.speedStep ?? 1,
    initColorReads,
    diags,
    opts,
    randomState,
    once,
    readOverrides,
  });

  const phases: Phase[] = [];
  if (initLines.length > 0) phases.push({ header: 'init', body: initLines });
  if (speedRes.stateLines.length > 0) phases.push({ header: 'state', body: speedRes.stateLines });
  // §7.2: tick phase exists whenever a speedExpression runs (not only tick
  // variants); the tick *family* only changes burst vs stream emission.
  if (speedRes.tickLines.length > 0) phases.push({ header: 'tick', body: speedRes.tickLines });
  if (speedRes.frameLines.length > 0) phases.push({ header: 'frame', body: speedRes.frameLines });
  phases.push({ header: 'look', body: lookBody(particle, rgba ? undefined : (unit.color ?? [1, 1, 1, 1])) });

  const cpt = clampRate(unit.cpt, lineNo, diags, once);
  const life = lifeLines(unit.age, lineNo, diags, opts, once);
  const topLevel = unit.tick
    ? [`emit stream rate ${cpt} max ${n}`, ...life]
    : [`emit burst count ${n}`, ...life];
  const lines = assembleEmitter(
    `cb_${unit.family}_${lineNo}`,
    unit.posTokens,
    topLevel,
    phases,
  );
  return { kind: 'emit', lines, commands: 1 };
}

/** Comparison operators (top-level): a predicate already comparing is
 *  emitted as-is, without the truthiness wrap (spec §7.3 L400-401). */
const COMPARISON_OPS = new Set(['==', '!=', '<', '>', '<=', '>=']);

/** Predicate shape per spec §7.3: top-level comparison → translated verbatim;
 *  any other shape wrapped in a `!= 0` truthiness test. */
function predicateSource(ast: Expr, translated: string): string {
  const isComparison = ast.k === 'bin' && COMPARISON_OPS.has(ast.op);
  return isComparison ? translated : `${translated} != 0`;
}

interface FlatEResult {
  /** Ordered update statements (velocity → color → user locals); excludes the
   *  trailing `cb_mt` advance pushed by the caller. */
  updateLines: string[];
  /** Ordered `with variable <name> <value>` seed strings (flat update scope;
   *  includes the `cb_mt` seed last). */
  seeds: string[];
  destroyRhs: string | null;
  colorWritten: boolean;
  /** Member-wise color writes for the flat `move { }` block (validator-proven
   *  form): flat look only carries a static hex color and `update { }` may
   *  target declared VARIABLES only, so E-written color channels ride
   *  `color.r/g/b/a = cb_*` assignments here instead. Empty when E writes no
   *  color. A channel whose final RHS reads particle-stage fields is emitted
   *  as a DIRECT per-particle `color.<member> = <rhs>` assignment instead. */
  colorMoves: string[];
  /** Velocity axes whose final RHS reads particle-stage fields (v1.3.5):
   *  `move { velocity.<axis> = <rhs> }` direct per-particle assignment — the
   *  emitter-level `update { cb_v<axis> = … }` chain cannot see particles
   *  (pd command-v2-design §4.3), so such axes bypass the cb_v* layer. Axes
   *  absent here keep the classic `update` + `move velocity.<axis> = cb_v<axis>`
   *  copy (byte-identical to v1.3.4 output). */
  velocityMoves: Map<string, string>;
  /** Axes whose final write kept the versioned `cb_v<axis>` chain (non-constant
   *  RHS, benchmark §3 dead-variable elimination): these need the `with
   *  variable cb_v<axis> 0` seed and the `move` copy. Axes absent here and
   *  absent from velocityMoves are never written: no seed, no update line, no
   *  move copy (the engine's velocity registers default to 0 — same values as
   *  the old zero-seeded copy, minus the dead state). */
  velVarAxes: string[];
}

/** Particle-stage read bindings for the flat `move { }` scope (spec §7.3
 *  v1.3.5; pd command-v2-design §4.3 field table L375-386): MOD per-particle
 *  identifiers the emitter-level `update { }` scope cannot supply. Bindings
 *  mirror translateSpeedChain's velocity map: dx/dy/dz are birth-time offset
 *  snapshots = `initial.pos.*` (local frame, anchor = command position),
 *  x/y/z are current position = `pos.*`, dis/s1/s2 derive from the current
 *  position, ddis/ds1/ds2 from `initial.pos.*`, age/life/progress map to the
 *  `particle.*` fields. dx-as-spawn-offset matches the ColorblockViewer
 *  reference wiki (Expressions.md: 「dx/dy/dz 初始相对位置(只读副本) 出生时
 *  快照,跨 tick 不变」). */
const PARTICLE_READBIND: ReadonlyMap<string, string> = new Map([
  ['x', 'pos.x'],
  ['y', 'pos.y'],
  ['z', 'pos.z'],
  ['dis', 'sqrt(pow(pos.x, 2) + pow(pos.y, 2) + pow(pos.z, 2))'],
  ['s1', 'atan2(pos.z, pos.x)'],
  ['s2', 'atan2(pos.y, sqrt(pow(pos.x, 2) + pow(pos.z, 2)))'],
  ['dx', 'initial.pos.x'],
  ['dy', 'initial.pos.y'],
  ['dz', 'initial.pos.z'],
  ['ddis', 'sqrt(pow(initial.pos.x, 2) + pow(initial.pos.y, 2) + pow(initial.pos.z, 2))'],
  ['ds1', 'atan2(initial.pos.z, initial.pos.x)'],
  ['ds2', 'atan2(initial.pos.y, sqrt(pow(initial.pos.x, 2) + pow(initial.pos.z, 2)))'],
  ['age', 'particle.ageTicks'],
  ['life', 'particle.lifeTicks'],
  ['progress', 'particle.progress'],
]);

/** Post-substitution string test: does the emitted RHS text still contain a
 *  particle-stage token? (initial.pos.* / particle.* / sample.* / pos.x|y|z —
 *  including tokens folded in by dis/s1/s2/ddis/ds1/ds2 bindings and the
 *  sample.index random salt.) False positives are impossible in practice:
 *  emitted cb_* variable names never contain these substrings. */
function usesParticleToken(rhs: string): boolean {
  return /initial\.pos|particle\.|sample\.|pos\.[xyz]/.test(rhs);
}

/**
 * Translate a conditional speedExpression into flat emitter sections (spec
 * §7.3 Form B, L434-450; v1.3.5 particle-stage routing). Mirrors
 * translateSpeedChain's walk — parallel assignment (all RHS evaluated in the
 * pre-statement environment, folded to the final write), versioned `cb_var_*`
 * user locals, record-only writes ignored — but targets the FLAT emitter:
 *
 *  - Pure-emitter RHS (no particle fields) keep the v1.3.4 shape:
 *    `update { cb_v<axis> = … }` + `move { velocity.<axis> = cb_v<axis> }`.
 *  - RHS reading particle-stage fields (x/y/z, dx/dy/dz, dis/s1/s2,
 *    ddis/ds1/ds2, age/life/progress — PARTICLE_READBIND) route to the
 *    per-particle `move { }` stage directly: velocity/color writes become
 *    `move { velocity.<axis> = … }` / `color.<member> = …`, and `destroy`
 *    already rides `move { scale = … }`. Emitter-level `update { }` may not
 *    reference particles (pd command-v2-design §4.3: update formulas read
 *    declared variables, `time.*` and lets only; particle fields belong to the
 *    particle stages), and `move` may read the post-update cb_* variables
 *    (§4.3 L369) — so the cb_mt timer still advances in `update`.
 *  - A user-local variable whose final RHS reads particle fields cannot be
 *    per-particle (with-variables are emitter-level): approximated to
 *    constant 0 + W-PARTICLE-STATE (once per name).
 *
 * Names outside every scope — including makeCtx passthroughs (pos/color/
 * initial) — bind to constant `0` per the spec L445-447 fallback rule, because
 * emitting them bare would hard-fail the target validator. `dt` and `time`
 * ARE in scope and stay unbound (passthrough). Unknown non-passthrough names
 * still degrade via makeCtx: `0` + W-UNKNOWN-ID once per name. cx/cy/cz bind
 * to `0`: the emitter anchor IS the command position, so the local frame
 * centers on it (same convention as x→pos.*).
 */

/** String-level redundant-paren stripping (benchmark §2): when the whole
 *  string is wrapped in one balanced outermost paren pair, return the inside.
 *  Applied only to final velocity/color/user/destroy/spawn RHS strings —
 *  never to `filter` text, whose `((A) && (B)) != 0` truthiness wrap's outer
 *  parens are load-bearing. */
function stripOuterParens(s: string): string {
  if (s.length < 2 || s[0] !== '(' || s[s.length - 1] !== ')') return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i === s.length - 1 ? s.slice(1, -1) : s;
    }
  }
  return s; // unbalanced (cannot arise from translateExpr output): leave as-is
}

/** True when the RHS text is pure numeric/operator characters (no identifier
 *  letters): safe to inline directly into a per-particle write instead of the
 *  emitter-level `cb_*` variable chain. Conservative — any [A-Za-z_] char
 *  counts as a reference. */
function isConstantRhs(rhs: string): boolean {
  return rhs.length > 0 && !/[A-Za-z_]/.test(rhs);
}

// ---------------------------------------------------------------------------
// Common subexpression elimination (benchmark §3): string-level greedy lift
// of repeated balanced `(...)` groups into one `let { … }` section, run on
// the FINAL translated strings (predicate + move/update RHS + surface
// formula) so bindings, diagnostics and random consumption are all already
// resolved.
// Flat-emitter ONLY (emitConditionalFlat is the sole call site): the block/
// static translators emit straight-line `let` chains whose statements are
// already bound-folded at emit time, so a cross-statement string pool would
// need version tracking for zero measurable savings (benchmark §3).
// ---------------------------------------------------------------------------

/** Every balanced paren pair in s (outermost AND nested), with positions. */
function balancedGroups(s: string): Array<{ start: number; end: number; body: string }> {
  const out: Array<{ start: number; end: number; body: string }> = [];
  const stack: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '(') stack.push(i);
    else if (c === ')') {
      const start = stack.pop();
      if (start !== undefined) out.push({ start, end: i, body: s.slice(start, i + 1) });
    }
  }
  return out;
}

/** Boundary-guarded occurrence count of `body` (a balanced `(...)` group) in
 *  s: the char before/after the match must not be an identifier/numeric char,
 *  so matches inside longer tokens or call arguments are not counted. */
function countOccurrences(s: string, body: string): number {
  let count = 0;
  let idx = s.indexOf(body);
  while (idx !== -1) {
    const before = idx > 0 ? s[idx - 1]! : '';
    const afterIdx = idx + body.length;
    const after = afterIdx < s.length ? s[afterIdx]! : '';
    if (
      (before === '' || !/[A-Za-z0-9_.]/.test(before)) &&
      (after === '' || !/[A-Za-z0-9_.]/.test(after))
    ) {
      count += 1;
      idx = s.indexOf(body, afterIdx);
    } else {
      idx = s.indexOf(body, idx + 1);
    }
  }
  return count;
}

/** Replace every boundary-guarded occurrence of `body` with `name`
 *  (left-to-right, non-overlapping). */
function replaceOccurrences(s: string, body: string, name: string): string {
  let out = '';
  let idx = 0;
  for (;;) {
    const hit = s.indexOf(body, idx);
    if (hit === -1) {
      out += s.slice(idx);
      break;
    }
    const before = hit > 0 ? s[hit - 1]! : '';
    const afterIdx = hit + body.length;
    const after = afterIdx < s.length ? s[afterIdx]! : '';
    if (
      (before === '' || !/[A-Za-z0-9_.]/.test(before)) &&
      (after === '' || !/[A-Za-z0-9_.]/.test(after))
    ) {
      out += s.slice(idx, hit) + name;
      idx = afterIdx;
    } else {
      out += s.slice(idx, hit + 1);
      idx = hit + 1;
    }
  }
  return out;
}

/** Node-count proxy for lift eligibility: identifier/numeric leaves (call
 *  names excluded) plus operator chars. `(pos.x*pos.x)` = 2 leaves + 1 op = 3
 *  → eligible; a bare `(a)` = 1 leaf + 0 ops → not. */
function nodeEstimate(body: string): number {
  const noCallNames = body.replace(/[A-Za-z_][A-Za-z0-9_]*(?=\s*\()/g, '');
  const leaves = noCallNames.match(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*|\d+(?:\.\d+)?/g);
  const ops = noCallNames.match(/[-+*/%^]/g);
  return (leaves?.length ?? 0) + (ops?.length ?? 0);
}

/** Calls that must never be duplicated by CSE (non-deterministic or
 *  unbounded-magnitude); the deterministic whitelist is PASSTHROUGH minus
 *  these. */
const CSE_BLOCKED_CALLS = new Set(['random', 'rand', 'hash', 'noise', 'fbm']);
const CSE_DETERMINISTIC_CALLS = new Set(
  [...PASSTHROUGH_CALLS].filter((n) => !CSE_BLOCKED_CALLS.has(n)),
);

/** True when every call name in s is on the deterministic passthrough
 *  whitelist. Unknown calls pass through verbatim and are rejected here too
 *  (their engine rejection stays visible; they must not be duplicated). */
function deterministicText(s: string): boolean {
  const re = /[A-Za-z_][A-Za-z0-9_]*(?=\s*\()/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (!CSE_DETERMINISTIC_CALLS.has(m[0]!)) return false;
  }
  return true;
}

/** Greedy longest-first CSE over the mutable pool of translated strings. A
 *  balanced group is lifted when it occurs ≥ 2 times across the CURRENT pool
 *  *and* the already-lifted bodies, its node proxy is ≥ 3, it is deterministic,
 *  and it references no `cb_*` state (a `let` section is parsed BEFORE the
 *  `with variable` seeds, so state refs would dangle). `allowParticleLets`
 *  false blocks particle-token bodies: ParticleViewer evaluates every let of
 *  a command eagerly in the EMITTER scope (withLets + emitterClock,
 *  emission.ts), so a let reading pos/particle would throw whenever the
 *  emitter also has an `update { }` section. The pool strings are updated in
 *  place; returns the lifted `[name, body]` pairs in EMISSION order.
 *
 *  NESTING (§3 quality): lift order is longest-first, and each shorter group
 *  is substituted INTO the longer bodies already lifted — so `5.236*u`
 *  collapses to `5.236*cb_c?` reusing the lifted `u` (one sqrt, not two).
 *  Because nesting makes earlier (longer) lets reference later (shorter) ones,
 *  and ParticleViewer `let` scope = EARLIER lets only (emitter.ts
 *  formulaNames()), the list is REVERSED for emission and renumbered
 *  sequentially so every `let` only references lets defined before it. */
function applyCSE(pool: string[], allowParticleLets: boolean): Array<[string, string]> {
  const seen = new Map<string, number>();
  for (const s of pool) {
    for (const g of balancedGroups(s)) {
      seen.set(g.body, (seen.get(g.body) ?? 0) + 1);
    }
  }
  const candidates = [...seen.entries()]
    .filter(
      ([body, n]) =>
        n >= 2 &&
        nodeEstimate(body) >= 3 &&
        deterministicText(body) &&
        !/\bcb_/.test(body) &&
        (allowParticleLets || !usesParticleToken(body)),
    )
    .sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));
  const lifted: Array<{ name: string; body: string }> = [];
  let counter = 0;
  for (const [body] of candidates) {
    // Count across the pool AND the longer bodies already lifted: a group
    // nested inside a lifted expression still counts toward its ≥2 share.
    let current = 0;
    for (const s of pool) current += countOccurrences(s, body);
    for (const l of lifted) current += countOccurrences(l.body, body);
    if (current < 2) continue; // nested/shorter candidates auto-drop below 2
    const name = `cb_c${(counter += 1)}`;
    for (let i = 0; i < pool.length; i++) {
      pool[i] = replaceOccurrences(pool[i]!, body, name);
    }
    // Nest: rewrite the longer bodies already lifted to reference this group.
    for (const l of lifted) {
      const nested = replaceOccurrences(l.body, body, name);
      if (nested !== l.body) l.body = nested;
    }
    lifted.push({ name, body });
  }
  // Emission order: reverse (shortest/subexpression first) so every referencee
  // is defined before its referencer, then renumber cb_c1..cbN sequentially.
  // The names AND the bodies AND the pool must all be rewritten through the same
  // bijection, or the sections would reference a name whose definition moved.
  lifted.reverse();
  const rename = new Map<string, string>();
  lifted.forEach((l, i) => rename.set(l.name, `cb_c${i + 1}`));
  const applyRename = (s: string): string =>
    s.replace(/\bcb_c\d+\b/g, (m) => rename.get(m) ?? m);
  for (const l of lifted) {
    l.name = rename.get(l.name)!;
    l.body = applyRename(l.body);
  }
  for (let i = 0; i < pool.length; i++) pool[i] = applyRename(pool[i]!);
  return lifted.map((l): [string, string] => [l.name, l.body]);
}

// ---------------------------------------------------------------------------
// Surface-cut detection (benchmark §4, `optimized` mode only): a predicate
// conjunct `abs(<axis> - f(<other axes>)) < eps` with a small positive eps
// describes an explicit 2D surface embedded in the 3D sample grid. Collapsing
// the grid along <axis> (from == to == 0) and writing `pos.<axis> = f(...)`
// at birth would make the surviving conjunct re-evaluate to `abs(0) < eps` —
// true — leaving the column grid UNFILTERED (Bug 1). Fix: the vacuous
// conjunct is REPLACED at the AST level (see the clip splice in
// emitConditional) by the boundary clip `from <= f(...) <= to` over the
// ORIGINAL axis range, so columns whose f falls outside the sampled grid are
// culled at birth while crest columns (f exactly on a range edge) survive.
// `spawn { pos.<axis> = … }` is validator-proven legal output-field syntax
// (emitter.ts setOutput birth phase; formulaNames includes pos).
// ---------------------------------------------------------------------------

interface SurfaceCut {
  axisIndex: 0 | 1 | 2;
  axisName: 'x' | 'y' | 'z';
  /** The surface formula f, in source identifiers (x/y/z); translated later
   *  in the predicate context where x/y/z bind to pos.x/pos.y/pos.z. */
  f: Expr;
  /** Index of the matched conjunct in the flattened top-level conjunction —
   *  the splice target for the Bug-1 boundary clip. */
  conjIndex: number;
}

const AXIS_INDEX: ReadonlyMap<string, 0 | 1 | 2> = new Map([
  ['x', 0],
  ['y', 1],
  ['z', 2],
]);

/** Top-level conjunction flatening (source `&` folds to output `&&`). */
function flattenConjuncts(e: Expr): Expr[] {
  if (e.k === 'bin' && (e.op === '&' || e.op === '&&')) {
    return [...flattenConjuncts(e.a), ...flattenConjuncts(e.b)];
  }
  return [e];
}

/** Replace the n-th leaf conjunct of the &&/& spine (leaf-counting DFS:
 *  nested conjunctions recurse, every other node counts as one leaf). Only
 *  nodes on the path to the replaced leaf are rebuilt; every unchanged
 *  subtree keeps its reference — so the predProgram splice driven by
 *  `stmt.e === predAst` stays consistent. Returns the original node when
 *  nothing changed. */
function replaceNthConjunct(e: Expr, replacement: Expr, n: number): Expr {
  if (e.k === 'bin' && (e.op === '&' || e.op === '&&')) {
    let count = 0;
    const walk = (node: Expr): Expr => {
      if (node.k === 'bin' && (node.op === '&' || node.op === '&&')) {
        const a = walk(node.a);
        const b = walk(node.b);
        if (a === node.a && b === node.b) return node;
        return { k: 'bin', op: node.op, a, b };
      }
      const idx = count++;
      return idx === n ? replacement : node;
    };
    return walk(e);
  }
  return n === 0 ? replacement : e;
}

/** Detect the first surface-cut conjunct, or null. Requirements (benchmark
 *  §4): comparison `<`/`<=`; one side a single-arg `abs(...)` whose inner is
 *  `coord - f` or `f - coord` with coord a bare x/y/z identifier; the other
 *  side a positive numeric-literal eps with `0 < eps ≤ step·0.55` (thin
 *  relative to the grid step, strictly positive so the birth-time
 *  re-evaluation `0 < eps` holds); f reads ONLY the two non-collapsed axes
 *  (identifier-node allowlist — deterministic call names such as exp/cos/sqrt
 *  are not variables and are ignored; every other identifier is either
 *  emitter-only, a zero-bound record field, or self-referential); f has no
 *  nondeterministic calls. */
function detectSurfaceCut(pred: Expr, step: number): SurfaceCut | null {
  const maxEps = step * 0.55;
  for (const [conjIndex, conj] of flattenConjuncts(pred).entries()) {
    if (conj.k !== 'bin' || (conj.op !== '<' && conj.op !== '<=')) continue;
    const pairs: Array<[Expr, Expr]> = [
      [conj.a, conj.b],
      [conj.b, conj.a],
    ];
    for (const [lhs, rhs] of pairs) {
      if (lhs.k !== 'call' || lhs.name !== 'abs' || lhs.args.length !== 1) continue;
      if (rhs.k !== 'num') continue;
      const eps = Number(rhs.text);
      if (!Number.isFinite(eps) || eps <= 0 || eps > maxEps + 1e-12) continue;
      const inner = lhs.args[0]!;
      if (inner.k !== 'bin' || inner.op !== '-') continue;
      let coordName: string | null = null;
      let f: Expr | null = null;
      if (inner.a.k === 'id' && AXIS_INDEX.has(inner.a.name)) {
        coordName = inner.a.name;
        f = inner.b;
      } else if (inner.b.k === 'id' && AXIS_INDEX.has(inner.b.name)) {
        coordName = inner.b.name;
        f = inner.a;
      }
      if (coordName === null || f === null) continue;
      // Only true identifier nodes count as referenced axes. collectIds would
      // also add call names (exp/cos/sqrt/…), which are deterministic math, not
      // variables, and would poison the axis allowlist below.
      const ids = new Set<string>();
      const collectAxisRefs = (e: Expr): void => {
        switch (e.k) {
          case 'id':
            ids.add(e.name);
            return;
          case 'un':
            collectAxisRefs(e.e);
            return;
          case 'bin':
            collectAxisRefs(e.a);
            collectAxisRefs(e.b);
            return;
          case 'tern':
            collectAxisRefs(e.c);
            collectAxisRefs(e.a);
            collectAxisRefs(e.b);
            return;
          case 'call':
            e.args.forEach(collectAxisRefs);
            return;
          case 'tuple':
            e.items.forEach(collectAxisRefs);
            return;
          default:
            return;
        }
      };
      collectAxisRefs(f);
      let axisFree = true;
      for (const id of ids) {
        if (id === coordName || !AXIS_INDEX.has(id)) {
          axisFree = false;
          break;
        }
      }
      if (!axisFree) continue;
      if (hasNonsimplifiableCall(f)) continue;
      return {
        axisIndex: AXIS_INDEX.get(coordName)!,
        axisName: coordName as 'x' | 'y' | 'z',
        f,
        conjIndex,
      };
    }
  }
  return null;
}

function translateFlatE(
  program: Program,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
  once: DiagOnce,
  head: [number, number, number, number],
  speedStep: number,
): FlatEResult {
  // benchmark §3: with an integer speedStep the cb_mt timer is a pure
  // (tick+1)·step counter — bit-equivalent to `particle.ageTicks + 1` (the
  // emitter update advances cb_mt once per tick, so at tick T with particle
  // age T, cb_mt = (T+1)·step). Integer-step commands therefore seed no cb_mt
  // and read the particle-stage clock instead; non-integer steps keep the
  // explicit timer. Form B's filter binds t → '0', so the swap only affects
  // E/move text; particle-token RHS in `update { }` re-route to direct
  // `move` writes via usesParticleToken (emitter scope has no particles —
  // emission.ts §4.3).
  const integerStep = Number.isInteger(speedStep);
  const tBinding = !integerStep
    ? 'cb_mt'
    : speedStep === 1
      ? '(particle.ageTicks + 1)'
      : `((particle.ageTicks + 1) * ${fmt(speedStep)})`;
  const reads = new Map<string, string>([
    ['t', tBinding],
    ['vx', 'cb_vx'],
    ['vy', 'cb_vy'],
    ['vz', 'cb_vz'],
    ['cr', fmt(head[0])],
    ['cg', fmt(head[1])],
    ['cb', fmt(head[2])],
    ['alpha', fmt(head[3])],
    // Out of scope in both stages: bind to 0 rather than passthrough — bare
    // emission would hard-fail the validator (undeclared identifier).
    ['i', '0'],
    ['pos', '0'],
    ['color', '0'],
    ['initial', '0'],
    ['n', '0'],
    ['u', '0'],
    ['cx', '0'],
    ['cy', '0'],
    ['cz', '0'],
    // Particle-stage fields (v1.3.5): valid ONLY inside `move { }` emissions;
    // usesParticleToken() routes the owning RHS accordingly (or degrades user
    // locals to 0). See PARTICLE_READBIND / command-v2-design §4.3.
    ...PARTICLE_READBIND,
  ]);
  const ctx = makeCtx(reads, lineNo, once, diags, opts, randomState);
  const userFactory = makeVarFactory('cb_var');
  const writesV = new Map<string, string>();
  const writesC = new Map<string, string>();
  const userNames = new Map<string, string>();
  const writesU = new Map<string, string>();
  let destroyRhs: string | null = null;
  let recSeen = false;

  // Bug 2 (benchmark §6, BOTH modes): pre-bind user targets whose first read
  // comes at or before their first write to a seeded cb_var_* slot, so the
  // pre-write read resolves to the slot (0 until the first update) instead of
  // degrading to '0'/W-UNKNOWN-ID. Names already bound in `reads` (i/n/u,
  // pos/color/initial, particle fields, t/dt/...) are deliberately skipped —
  // the pre-bind only claims unbound user names; engine-owned dt/time stay off
  // the user path. Filling `userNames` lets the seed loop below emit
  // `with variable <slot> 0` and the update loop reassign the slot every tick.
  const flatSkip = new Set(['dt', 'time']);
  const flatScan = scanWriteReadOrder(program);
  for (const [target, wIdx] of flatScan.firstWrite) {
    const rIdx = flatScan.firstRead.get(target);
    if (rIdx === undefined || rIdx > wIdx) continue;
    if (reads.has(target) || flatSkip.has(target)) continue;
    const slot = userFactory(target);
    userNames.set(target, slot);
    reads.set(target, slot);
  }

  for (const stmt of program) {
    const stmtWrites = new Map<string, string>();
    if (stmt.k === 'expr') {
      translateExpr(stmt.e, ctx);
      continue;
    }
    const { values, notes } = flattenValues(stmt.values, stmt.targets.length);
    noteFlatten(notes, lineNo, diags, once);
    // simplifyExpr: value-preserving strength reduction (^2 → mul, identity
    // folds) applied only to hot per-particle text — benchmark §2.
    const rhsList = values.map((v) => translateExpr(simplifyExpr(v), ctx));
    stmt.targets.forEach((target, i) => {
      const rhs = rhsList[i] ?? '0';
      if (VELOCITY_FIELDS.has(target)) {
        writesV.set(target, rhs);
        stmtWrites.set(target, rhs);
      } else if (COLOR_FIELDS.has(target)) {
        writesC.set(target, rhs);
        stmtWrites.set(target, rhs);
      } else if (target === 'destroy') {
        destroyRhs = rhs;
        stmtWrites.set(target, rhs);
        if (!once.has(DIAG.DESTROY)) {
          once.add(DIAG.DESTROY);
          pushDiag(
            diags,
            lineNo,
            DIAG.DESTROY,
            'warning',
            'destroy write approximated as scale=0 in move section (particles are not removed)',
          );
        }
      } else if (target === 't') {
        if (!once.has(DIAG.RO_T)) {
          once.add(DIAG.RO_T);
          pushDiag(
            diags,
            lineNo,
            DIAG.RO_T,
            'warning',
            "write to read-only 't' ignored; cb_mt resets each command run",
          );
        }
      } else if (RECORD_ONLY_FIELDS.has(target)) {
        // Record-only MOD fields have no motion effect in this scope: record
        // and ignore (aggregated into one info per command below).
        recSeen = true;
      } else {
        // User-local variable (spec §6.1/§6.3 v1.3): benchmark §3 dead-variable
        // elimination — a purely constant write inlines the value into every
        // later read directly (no cb_var_* allocation, no seed, no update
        // line); a non-constant write allocates the versioned `cb_var_*`
        // state variable, seeded 0 (unwritten = MOD field default 0).
        // Bug 2 exception: a pre-bound target (first read at/before first
        // write) already owns a seeded slot from the pre-scan above — the
        // constant branch's writesU entry then passes the userNames gate in
        // the update loop and reassigns `slot = rhs` every tick, so pre-write
        // reads observe the written value from the next tick (sequential
        // re-execution, matching the speed chain).
        // Reserved builtin names lower too (no warning, §6.1).
        if (isConstantRhs(rhs)) {
          writesU.set(target, rhs);
          stmtWrites.set(target, rhs);
        } else {
          if (!userNames.has(target)) userNames.set(target, userFactory(target));
          writesU.set(target, rhs);
          stmtWrites.set(target, userNames.get(target) ?? target);
        }
      }
    });
    // Post-statement: later reads inline the new binding (§6.3 parallel
    // assignment — every RHS saw the pre-statement environment).
    for (const [k, v] of stmtWrites) reads.set(k, v);
  }

  if (recSeen && !once.has(DIAG.REC_FIELD)) {
    once.add(DIAG.REC_FIELD);
    pushDiag(
      diags,
      lineNo,
      DIAG.REC_FIELD,
      'info',
      'record-only writes ignored in flat update scope (no motion effect)',
    );
  }

  // benchmark §3 routing (dead-variable elimination): split the folded final
  // writes by what the emitted text actually needs. `update { }` keeps only
  // emitter-level math (cb_v*/cb_c*/cb_var_* chains something still reads);
  // particle-reading AND purely-constant RHS move to direct per-particle
  // `move { }` writes built below. String-level tests on the FINAL folded
  // RHS — cross-axis/cross-color reads inlined by the substitution chain
  // (stmtWrites → reads.set) keep the particle tokens alive, so a later
  // "pure-looking" assignment that inlines an earlier particle one is
  // classified by its actual emitted text.
  const rhsTexts: string[] = [
    ...writesV.values(),
    ...writesC.values(),
    ...writesU.values(),
    ...(destroyRhs !== null ? [destroyRhs] : []),
  ];
  const nameReferenced = (name: string): boolean =>
    rhsTexts.some((t) => new RegExp(`\\b${name}\\b`).test(t));

  const updateLines: string[] = [];
  const velocityMoves = new Map<string, string>();
  const velVarAxes: string[] = [];
  const velSeedSet = new Set<string>();
  for (const axis of ['vx', 'vy', 'vz'] as const) {
    const cbName = `cb_${axis}`;
    const raw = writesV.get(axis);
    if (raw === undefined) {
      // Never written, but other text may still read the name (reads maps
      // vx/vy/vz → cb_v*). Keep it declared-and-zero so the reader cannot
      // dangle; no update line, no move copy (velocity stays 0 either way).
      if (nameReferenced(cbName)) velSeedSet.add(cbName);
      continue;
    }
    const rhs = stripOuterParens(raw);
    if (usesParticleToken(rhs)) {
      // Direct per-particle move write; the chain (if also read by name)
      // stays seeded-0 (pre-v1.3.6 stale-read quirk preserved).
      velocityMoves.set(axis.slice(1), rhs);
      if (nameReferenced(cbName)) velSeedSet.add(cbName);
    } else if (isConstantRhs(rhs) && !nameReferenced(cbName)) {
      // Dead variable (benchmark §3): pure constant nobody else reads —
      // inline into the move write; no seed, no update line, no copy.
      velocityMoves.set(axis.slice(1), rhs);
    } else {
      // Versioned chain: seed + update + `move` copy (or a referenced-but-
      // direct axis keeps only the seed above).
      updateLines.push(`cb_${axis} = ${rhs}`);
      velVarAxes.push(axis.slice(1));
      velSeedSet.add(cbName);
    }
  }

  const colorVarKeys: string[] = [];
  for (const key of ['cr', 'cg', 'cb', 'alpha'] as const) {
    const rhs = writesC.get(key);
    if (rhs === undefined) continue;
    const stripped = stripOuterParens(rhs);
    if (usesParticleToken(stripped) || isConstantRhs(stripped)) continue; // direct move write
    const varName = key === 'alpha' ? 'ca' : key;
    colorVarKeys.push(varName);
    updateLines.push(`cb_${varName} = ${stripped}`);
  }

  for (const [target, rhs] of writesU) {
    const name = userNames.get(target) ?? target;
    if (usesParticleToken(rhs)) {
      // With-variables are emitter-level: an update line reading particle
      // fields would eval once per tick, not per particle. Approximate to 0.
      const key = `${DIAG.PARTICLE_STATE}|${name}`;
      if (!once.has(key)) {
        once.add(key);
        pushDiag(
          diags,
          lineNo,
          DIAG.PARTICLE_STATE,
          'warning',
          `user variable '${name}' is assigned from particle-stage fields; emitter state is not per-particle, approximated to 0`,
        );
      }
      updateLines.push(`${name} = 0`);
    } else if (userNames.has(target)) {
      updateLines.push(`${name} = ${stripOuterParens(rhs)}`);
    }
    // Constant-only locals never allocated a cb_var_*: their value was
    // inlined into every read at write time — no seed, no update line.
  }

  // Seed order (flat scope builds streaming-order): cb_v* (only axes whose
  // name survives — written-chain, read-through, or unwritten-but-referenced;
  // benchmark §3 dead-variable elimination), color vars (seeded with the
  // head render constants, only channels with a cb_c* chain), user locals,
  // then `cb_mt` LAST (it precedes `update` in the scope; seeded only for
  // non-integer speedStep, where it remains the real timer).
  const seeds: string[] = [];
  for (const axis of ['vx', 'vy', 'vz'] as const) {
    if (velSeedSet.has(`cb_${axis}`)) seeds.push(`with variable cb_${axis} 0`);
  }
  const headSeed: Record<string, number> = { cr: head[0], cg: head[1], cb: head[2], ca: head[3] };
  for (const varName of colorVarKeys) {
    seeds.push(`with variable cb_${varName} ${fmt(headSeed[varName]!)}`);
  }
  for (const name of userNames.values()) seeds.push(`with variable ${name} 0`);
  if (!integerStep) seeds.push('with variable cb_mt 0');

  // Member-wise color moves for the flat `move { }` block — only channels E
  // actually writes (unwritten cb_* would otherwise dangle). Whole `color =`
  // mixed with `color.a =` in one block reports issue.duplicate, so member-only
  // assignments are the accepted form (probes g1/g3). Particle-reading (v1.3.5)
  // and purely-constant (benchmark §3) channels skip the cb_c* variable
  // round-trip and assign the engine field directly — `color.<member>` is a
  // particle attribute legal in `move { }`.
  const colorMoves: string[] = [];
  for (const key of ['cr', 'cg', 'cb', 'alpha'] as const) {
    const rhs = writesC.get(key);
    if (rhs === undefined) continue;
    const stripped = stripOuterParens(rhs);
    const member = key === 'alpha' ? 'a' : key.slice(1); // cr→r, cg→g, cb→b
    colorMoves.push(
      usesParticleToken(stripped) || isConstantRhs(stripped)
        ? `color.${member} = ${stripped}`
        : `color.${member} = cb_${key === 'alpha' ? 'ca' : key}`,
    );
  }

  return {
    updateLines,
    seeds,
    destroyRhs: destroyRhs !== null ? stripOuterParens(destroyRhs) : null,
    colorWritten: writesC.size > 0,
    colorMoves,
    velocityMoves,
    velVarAxes,
  };
}

/**
 * Flat single-line conditional form (spec §7.3 Form B, L420-433): exactly
 * one logical command — `sample grid` enumeration + birth-time `filter`
 * culling, optional `with variable`/`update`/`move` speed chain, `look`,
 * optional bare `life`, and `burst instanced` LAST (§flat grammar: burst
 * calls input.finish(); golden grammar test exempts these lines by regex).
 */
function emitConditionalFlat(args: {
  unit: ConditionalUnit;
  lineNo: number;
  diags: Diagnostic[];
  opts: EmitOptions;
  randomState: RandomState;
  once: DiagOnce;
  name: string;
  posTokens: [string, string, string];
  gridFrom: string;
  gridTo: string;
  PRED: string | null;
  hasE: boolean;
  sp: [number, number, number];
  particle: string;
  head: [number, number, number, number];
  lifeClause: string | null;
  /** Benchmark §4 (optimized mode only): a surface cut `abs(<axis> - f) < eps`
   *  — the grid is already collapsed along <axis>, and fStr (predicate-bind
   *  translation, outer parens stripped) rides a birth-time
   *  `pos.<axis> = fStr` spawn write that re-injects the surface. */
  surface: { axis: 'x' | 'y' | 'z'; fStr: string } | null;
}): EmitOutcome {
  const { unit, lineNo, diags, opts, randomState, once } = args;
  const integerStep = Number.isInteger(unit.speedStep ?? 1);

  let destroyRhs: string | null = null;
  let colorMoves: string[] = [];
  let velocityMoves: Map<string, string> = new Map();
  let velVarAxes: string[] = [];
  let seeds: string[] = [];
  let updateLines: string[] = [];
  if (args.hasE) {
    const eRes = translateFlatE(
      parseExpression(unit.expression ?? ''),
      lineNo,
      diags,
      opts,
      randomState,
      once,
      args.head,
      unit.speedStep ?? 1,
    );
    destroyRhs = eRes.destroyRhs;
    colorMoves = eRes.colorMoves;
    velocityMoves = eRes.velocityMoves;
    velVarAxes = eRes.velVarAxes;
    seeds = eRes.seeds;
    updateLines = eRes.updateLines;
  }

  // Benchmark §3: the whole `update { … }` section is gated — emitted only
  // when something survives at the emitter level (a chain write line) or the
  // step is non-integer (the cb_mt timer must still advance). The gate also
  // drives CSE safety: ParticleViewer evaluates EVERY `let` binding eagerly
  // in EMITTER scope only while an update section runs (emission.ts
  // withLets(command, emitterClock(…)) — no particle fields there), so
  // particle-token lets are liftable only when no update section emits.
  const hasUpdateSection = updateLines.length > 0 || !integerStep;

  // CSE pool (§3): every final translated string that gets emitted — the
  // predicate, the surface formula, per-axis direct velocity RHS, the color
  // move lines, the update lines, and the destroy predicate. Index bookkeeping
  // lets each section rebuild from the pool after CSE rewrote it in place.
  const pool: string[] = [];
  const predIdx = args.PRED !== null ? pool.push(args.PRED) - 1 : -1;
  const surfIdx = args.surface !== null ? pool.push(args.surface.fStr) - 1 : -1;
  const velIdx = new Map<string, number>();
  for (const axis of AXIS_NAMES) {
    const direct = velocityMoves.get(axis);
    if (direct !== undefined) velIdx.set(axis, pool.push(direct) - 1);
  }
  const colorIdx = colorMoves.map((line) => pool.push(line) - 1);
  const updateIdx = updateLines.map((line) => pool.push(line) - 1);
  const destroyIdx = destroyRhs !== null ? pool.push(destroyRhs) - 1 : -1;
  const lets = applyCSE(pool, !hasUpdateSection);

  // Section order is free: the emitter.ts section loop (`input.choice(sections)`)
  // accepts any order; only non-repeatable sections (at/sample/filter/look/life/
  // rate/max/burst/…) are `once()`-gated, while let/spawn/move/with/update/both
  // repeat. Emitted order: header → sample → let → spawn → filter → with seeds
  // → update → move → look → life → rate → burst.
  const parts: string[] = [
    `pdraw particle emitter ${args.name} at ${args.posTokens[0]} ${args.posTokens[1]} ${args.posTokens[2]}`,
    `sample grid from ${args.gridFrom} to ${args.gridTo} step ${fmt(unit.step)}`,
  ];
  if (lets.length > 0) {
    parts.push(`let { ${lets.map(([n, body]) => `${n} = ${body}`).join('; ')} }`);
  }
  if (surfIdx >= 0) {
    // §4: spawn writes run at birth BEFORE the birth-time filter (emission.ts
    // birth()), so the collapsed filter's surface conjunct re-evaluates at
    // |0| < eps — true — and the remaining conjuncts cull exactly as before.
    // The filter TEXT is byte-identical to the faithful mode, so the optimized
    // output can never emit validate-failing syntax.
    parts.push(
      `spawn { pos.${args.surface!.axis} = ${stripOuterParens(pool[surfIdx]!)} }`,
    );
  }
  // §7.3: the current visitor grammar takes flat-emitter culling formulas as
  // quoted arguments (`filter "expr"`), see ParticleViewer test/preview.test.ts.
  // v1.3.5: `filter` is an optional section — a bare `null` predicate (MOD
  // full-point semantics) omits it entirely instead of culling everything.
  const PRED = predIdx >= 0 ? pool[predIdx]! : null;
  if (PRED !== null) parts.push(`filter "${PRED}"`);
  // Space-joined (NOT `;`-joined): the flat section reader consumes bare
  // tokens between sections; a stray `;` after a numeric argument hard-fails
  // (probe d1). `;` remains the statement separator INSIDE { } blocks only.
  if (seeds.length > 0) parts.push(seeds.join(' '));
  if (hasUpdateSection) {
    // E first, then the t-advance (§7.4 order rule: E reads the old cb_mt,
    // matching MOD `data.t = moveT`-first semantics). speedStep default 1,
    // same as translateSpeedChain. Benchmark §3: the advance rides ONLY for
    // non-integer steps — integer-step commands read particle.ageTicks in the
    // E/move text instead (parity: at tick T with particle age T, the old
    // cb_mt = (T+1)·step ≡ ageTicks + 1 for integer step).
    const updateBody = updateIdx.map((i) => pool[i]!);
    if (!integerStep) updateBody.push(`cb_mt = cb_mt + ${fmt(unit.speedStep ?? 1)}`);
    parts.push(`update { ${updateBody.join('; ')} }`);
  }

  const moveStmts: string[] = [];
  if (args.hasE) {
    // E-written color channels ride the move block as member-wise assignments
    // (flat look carries only the static spawn-frame color; `update { }` may
    // target declared variables only — output fields hard-fail there).
    for (const i of colorIdx) moveStmts.push(pool[i]!);
    for (const axis of AXIS_NAMES) {
      // §7.3 (v1.3.4): move copies the cb_v* speed variables into the engine
      // velocity registers EVERY tick per particle; the engine integrates
      // pos += vel per tick (emission.ts L166/L175-176). Manual `dt * 20`
      // position integration is retired (frame-rate dependent, wrong scale).
      // v1.3.5: axes whose final RHS reads particle fields bypass the cb_v*
      // layer (update is emitter-level) and assign the field directly.
      // Benchmark §3: an axis with neither a direct write nor a surviving
      // cb_v chain gets NO move line — the engine velocity register stays at
      // its default 0, exactly the value the old zero-seeded copy wrote.
      const vi = velIdx.get(axis);
      if (vi !== undefined) {
        moveStmts.push(`velocity.${axis} = ${pool[vi]!}`);
      } else if (velVarAxes.includes(axis)) {
        moveStmts.push(`velocity.${axis} = cb_v${axis}`);
      }
    }
  } else if (!(args.sp[0] === 0 && args.sp[1] === 0 && args.sp[2] === 0)) {
    // Static speed3 (no speedExpression): inline constant velocity per axis
    // into the registers (§7.3); the engine integrates uniform motion.
    for (const [i, axis] of AXIS_NAMES.entries()) {
      moveStmts.push(`velocity.${axis} = ${fmt(args.sp[i] ?? 0)}`);
    }
  }
  if (destroyIdx >= 0) {
    moveStmts.push(`scale = (((${pool[destroyIdx]}) != 0) ? 0 : 1)`);
  }
  if (moveStmts.length > 0) parts.push(`move { ${moveStmts.join('; ')} }`);

  // Flat look is ONE bare key-value section — no braces, no `=`, no `;`
  // (readLook 'emitter' context, appearance.ts L120-181; probe d1): texture,
  // STATIC color — named or #rrggbb/#rrggbbaa (parseHexColor accepts 6 or 8
  // hex digits, colors.ts L135-139; no rgb() and no alpha field in flat look)
  // — plus flags via input.flag(), which consumes ONLY true/false (input.ts
  // L226-230: bare `none` is not consumed → hard-fail). Alpha ≠ 1 rides the
  // 8-digit hex form; E-written channels ride the move-block member writes
  // above, so the look color stays the spawn-frame fallback from the head.
  const hexByte = (c: number): string =>
    Math.max(0, Math.min(255, Math.round(c * 255))).toString(16).padStart(2, '0');
  const aByte = Math.max(0, Math.min(255, Math.round(args.head[3] * 255)));
  const rgbHex = `#${hexByte(args.head[0])}${hexByte(args.head[1])}${hexByte(args.head[2])}`;
  const colorHex = aByte === 255 ? rgbHex : rgbHex + hexByte(aByte);
  parts.push(`look texture ${args.particle} color ${colorHex} glow false`);
  if (args.lifeClause !== null) parts.push(args.lifeClause);
  // One-shot burst semantics (spec §7.3): MOD generates the WHOLE matching
  // surface the instant the command runs, so the emitter must not trickle at
  // the default rate (8 seeds/tick → a 337k-cell grid needs 42k ticks, far
  // beyond any preview/validation window and visually useless). pd doc pair
  // `rate all max all` = "set both to the sample count" (particle-commands.md
  // L261, command-v2-design.md L414): the full seed set is attempted every
  // tick from t=0 and the burst completes in ceil(G / limit) ticks.
  parts.push('rate all max all');
  parts.push('burst instanced'); // MUST be last (§flat grammar: burst finishes input).

  return { kind: 'emit', lines: [parts.join(' ')], commands: 1 };
}

/**
 * Conditional unit emitter (spec §7.3 v1.3 hybrid): exactly ONE command per
 * unit, native culling instead of the retired scale-gate hack.
 * - Form A (compose + `draw grid … where` culling): zero motion, predicate
 *   where-legal (no `t`/`time`/`random()` references), G ≤ COMPOSE_CELLS_MAX.
 * - Form B (flat emitter + birth-time `filter`): everything else — motion,
 *   non-static speed, huge grid, or a predicate the compose where-rule
 *   forbids.
 * Predicate-mismatching cells are never generated at all (engine-side
 * culling), so no invisible scale-gated junk points are emitted and the
 * v1.2 W-GATED gate frame is gone. Grid: aligned endpoints per §7.3
 * L385-389; G > GRID_HARD_CELLS → skip (W-GRIDHUGE warning); G >
 * GRID_WARN_CELLS → info (W-GRIDBIG, perf hint only, NO chunking).
 */
function emitConditional(
  unit: ConditionalUnit,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): EmitOutcome {
  const once = new DiagOnce();
  if (unit.step <= 0) {
    pushDiag(diags, lineNo, DIAG.NSTEP, 'warning', `step=${fmt(unit.step)} <= 0; command skipped`);
    return { kind: 'skip', reason: 'step <= 0 (W-NSTEP)' };
  }
  // Predicate: parse once, BEFORE the grid is built — benchmark §4's surface-
  // cut detection needs the AST to decide the effective grid. The reference
  // set + motion state decide Form A eligibility (§7.3 L403-406).
  // v1.3.5: bare `null` predicate = MOD full-point semantics (wiki examples:
  // 「null 表达式 = 全点生成」). Translating the identifier `null` as const 0
  // would emit `where (0 != 0)` — culling EVERY point, inverting the
  // semantics — so the culling clause is omitted entirely instead.
  const predAll = unit.predicate.trim().toLowerCase() === 'null';
  let predAst: Expr | null = null;
  let predProgram: Program = [];
  if (!predAll) {
    predProgram = parseExpression(unit.predicate);
    for (const stmt of predProgram) {
      if (stmt.k === 'expr') predAst = stmt.e;
    }
    if (predAst === null) {
      pushDiag(
        diags,
        lineNo,
        DIAG.EXPR_PARSE,
        'warning',
        'predicate contains no expression; command skipped',
      );
      return { kind: 'skip', reason: 'predicate has no expression (W-EXPR-PARSE)' };
    }
  }
  const hasE = unit.expression !== undefined && unit.expression !== '';

  // Benchmark §4 (optimized mode only): an explicit surface conjunction
  // `abs(<axis> - f(<other two axes>)) < eps` with eps ≤ step·0.55 describes a
  // 2D sheet that the 3D grid currently samples WITH HOLES through. Collapse
  // the grid along <axis> (effective radius 0 → a single slice) and re-inject
  // the surface as a birth-time `pos.<axis> = f(...)` spawn write: spawn writes
  // run at birth BEFORE the birth-time filter (emission.ts birth()), so the
  // collapsed filter's surface conjunct always re-evaluates true — which would
  // leave the column grid UNFILTERED (Bug 1). Fix: the vacuous conjunct is
  // REPLACED by the boundary clip `from <= f(...) <= to` over the ORIGINAL axis
  // range (splice below the grid closure), so columns whose f falls outside
  // the sampled grid are culled at birth and crest columns (f exactly on a
  // range edge) survive. Form B only (hasE): Form A's compose has no motion
  // phase to hang a spawn write on, and its where-clause already culls the
  // same cells natively.
  const surface =
    opts.mode === 'optimized' && hasE && predAst !== null
      ? detectSurfaceCut(predAst, unit.step)
      : null;

  const [rx, ry, rz] = unit.range;
  const grid = (r: number, step: number) => {
    const n = 2 * Math.max(0, Math.floor(Math.abs(r) / step + 1e-9)) + 1;
    // Snap aligned-endpoint arithmetic: -0.6 + 12*0.1 lands on
    // 0.6000000000000002 in binary float; emit the intended 0.6 (cosmetic,
    // 1e-12 tolerance is far below the step quantum 0.1).
    const snap = (v: number) => {
      const s = Math.round(v * 1e12) / 1e12;
      return s === 0 ? 0 : s;
    };
    return { n, from: snap(-r), to: snap(-r + (n - 1) * step) };
  };
  // §4: on a detected surface axis the grid collapses to a single slice
  // (r = 0 → n = 1, from = to = 0); the caps below measure the REDUCED count.
  const gx = grid(surface !== null && surface.axisIndex === 0 ? 0 : rx, unit.step);
  const gy = grid(surface !== null && surface.axisIndex === 1 ? 0 : ry, unit.step);
  const gz = grid(surface !== null && surface.axisIndex === 2 ? 0 : rz, unit.step);
  // Bug 1 boundary clip: replace the (now vacuous) surface conjunct with
  // `from <= f(...) <= to` over the ORIGINAL axis range, so columns whose f
  // falls outside the sampled grid are culled at birth while crest columns
  // (f exactly on a range edge) survive. Spliced into the predicate AST by
  // reference equality BEFORE predIds/predReads are computed, so the clip
  // rides the normal translation path — it adds only num/bin nodes (no new
  // ids, no random consumption). Unconditional on the detection gate above
  // (optimized + Form B already ensured there).
  if (surface !== null && predAst !== null) {
    const original = grid(unit.range[surface.axisIndex], unit.step);
    const clip: Expr = {
      k: 'bin',
      op: '&&',
      a: {
        k: 'bin',
        op: '>=',
        a: surface.f,
        b: { k: 'num', text: fmt(original.from), v: original.from },
      },
      b: {
        k: 'bin',
        op: '<=',
        a: surface.f,
        b: { k: 'num', text: fmt(original.to), v: original.to },
      },
    };
    for (const stmt of predProgram) {
      if (stmt.k === 'expr' && stmt.e === predAst) {
        stmt.e = replaceNthConjunct(stmt.e, clip, surface.conjIndex);
        predAst = stmt.e;
        break;
      }
    }
  }
  const cells = gx.n * gy.n * gz.n;
  if (cells > GRID_HARD_CELLS) {
    pushDiag(
      diags,
      lineNo,
      DIAG.GRIDHUGE,
      'warning',
      `grid cells ${cells} > ${GRID_HARD_CELLS}; command skipped`,
    );
    return { kind: 'skip', reason: `grid too large (${cells} cells)` };
  }
  if (cells > GRID_WARN_CELLS) {
    pushDiag(
      diags,
      lineNo,
      DIAG.GRIDBIG,
      'info',
      `grid cells ${cells} > ${GRID_WARN_CELLS}; single-command emission — verify server performance`,
    );
  }

  const particle = particleRef(unit.particle, lineNo, diags, once);
  const head: [number, number, number, number] = unit.color ?? [1, 1, 1, 1];

  const predIds = new Set<string>();
  if (predAst !== null) collectIds(predAst, predIds);
  const sp: [number, number, number] = unit.speed ?? [0, 0, 0];
  const formA =
    !hasE &&
    sp[0] === 0 &&
    sp[1] === 0 &&
    sp[2] === 0 &&
    !predIds.has('t') &&
    !predIds.has('time') &&
    (predAst === null || !hasRandom(predAst)) &&
    cells <= COMPOSE_CELLS_MAX;

  // Predicate read environment (spec §7.3 L395-401 + §6.2 static table):
  // Form A binds grid coordinates to `sample.*` fields (the only legal
  // direct members inside compose `where`); Form B binds them to the
  // particle `pos` field (spawn position = grid-cell offset).
  const predReads = new Map<string, string>();
  if (formA) {
    predReads.set('i', 'sample.index');
    predReads.set('t', '0');
    predReads.set('x', 'sample.pos.x');
    predReads.set('y', 'sample.pos.y');
    predReads.set('z', 'sample.pos.z');
    predReads.set(
      'dis',
      'sqrt(pow(sample.pos.x, 2) + pow(sample.pos.y, 2) + pow(sample.pos.z, 2))',
    );
    predReads.set('s1', 'atan2(sample.pos.z, sample.pos.x)');
    predReads.set(
      's2',
      'atan2(sample.pos.y, sqrt(pow(sample.pos.x, 2) + pow(sample.pos.z, 2)))',
    );
    predReads.set('age', fmt(unit.age ?? 0));
    predReads.set('life', '0');
  } else {
    predReads.set('t', '0');
    predReads.set('x', 'pos.x');
    predReads.set('y', 'pos.y');
    predReads.set('z', 'pos.z');
    predReads.set('dis', 'sqrt(pow(pos.x, 2) + pow(pos.y, 2) + pow(pos.z, 2))');
    predReads.set('s1', 'atan2(pos.z, pos.x)');
    predReads.set('s2', 'atan2(pos.y, sqrt(pow(pos.x, 2) + pow(pos.z, 2)))');
    predReads.set('age', fmt(unit.age ?? 0));
    predReads.set('life', 'life');
  }
  predReads.set('cr', fmt(head[0]));
  predReads.set('cg', fmt(head[1]));
  predReads.set('cb', fmt(head[2]));
  predReads.set('alpha', fmt(head[3]));
  // Record-only / motion fields: predicate reads see constants (§6.2 grid
  // table — these are never written in a spawn-time culling context).
  for (const f of [
    'dx', 'dy', 'dz', 'ddis', 'ds1', 'ds2', 'cx', 'cy', 'cz', 'vx', 'vy', 'vz', 'destroy',
  ]) {
    predReads.set(f, '0');
  }
  const predCtx = makeCtx(predReads, lineNo, once, diags, opts, randomState);
  let PRED: string | null = null;
  let surfaceF: string | null = null;
  if (predAst !== null) {
    let predSrc: string | null = null;
    for (const stmt of predProgram) {
      if (stmt.k === 'expr') {
        // Benchmark §2/§3: value-preserving simplification (^2 → mul, constant
        // folding, redundant outer parens) BEFORE binding — gives the filter
        // and the CSE pool their `(pos.x*pos.x)` shapes (benchmark problem 1:
        // the filter gets at least the x²/z² strength reduction). simplifyExpr
        // preserves the top-level node kind/op, so predicateSource's
        // comparison-vs-`!= 0` quirk handling is unaffected.
        predSrc = translateExpr(simplifyExpr(stmt.e), predCtx);
      }
    }
    if (predSrc === null) {
      // Unreachable after the predAst check above; keeps the type narrowing.
      pushDiag(
        diags,
        lineNo,
        DIAG.EXPR_PARSE,
        'warning',
        'predicate contains no expression; command skipped',
      );
      return { kind: 'skip', reason: 'predicate has no expression (W-EXPR-PARSE)' };
    }
    PRED = predicateSource(predAst, predSrc);
    if (surface !== null) {
      // Surface formula in the SAME predicate bind context (x/y/z → pos.*,
      // dis/s1/s2 → initial.pos.*), simplified for the same reason. Paren
      // stripping is safe here: the value rides a `spawn { pos.<axis> = … }`
      // assignment, never a quoted filter where outer parens are load-bearing
      // (`((A) && (B)) != 0`).
      surfaceF = stripOuterParens(translateExpr(simplifyExpr(surface.f), predCtx));
    }
  }

  const name = `cb_cond_${lineNo}`;
  const gridFrom = `${fmt(gx.from)} ${fmt(gy.from)} ${fmt(gz.from)}`;
  const gridTo = `${fmt(gx.to)} ${fmt(gy.to)} ${fmt(gz.to)}`;
  const lifeClause = flatLife(unit.age, lineNo, diags, opts, once);

  if (formA) {
    // Form A — native compose `where` culling (spec §7.3 template L407-416).
    // v1.3.5: `null` predicate → no culling clause at all (full point set).
    const whereClause = PRED === null ? '' : ` where (${PRED})`;
    const look = lookBody(particle, unit.color ?? [1, 1, 1, 1]);
    const block: string[] = [
      `pdraw particle compose ${name} at ${unit.posTokens[0]} ${unit.posTokens[1]} ${unit.posTokens[2]} {`,
      `  draw grid from ${gridFrom} to ${gridTo} step ${fmt(unit.step)}${whereClause} render points {`,
      `    look { ${look.join('; ')} }`,
      `  }`,
    ];
    if (lifeClause !== null) block.push(`  ${lifeClause}`);
    block.push('}');
    const lines = block.map((l, i) => (i === block.length - 1 ? l : `${l} \\`));
    return { kind: 'emit', lines, commands: 1 };
  }

  return emitConditionalFlat({
    unit,
    lineNo,
    diags,
    opts,
    randomState,
    once,
    name,
    posTokens: unit.posTokens,
    gridFrom,
    gridTo,
    PRED,
    hasE,
    sp,
    particle,
    head,
    lifeClause,
    surface:
      surface !== null && surfaceF !== null
        ? { axis: surface.axisName, fStr: surfaceF }
        : null,
  });
}

// ---------------------------------------------------------------------------
// Unit dispatch
// ---------------------------------------------------------------------------

function resolveSpawn(unit: ParsedUnit, lineNo: number, out: EmitOutcome): UnitEmit {
  if (out.kind === 'skip') {
    return {
      lines: [
        `# [cb2pdraw] line ${lineNo}: skipped: ${out.reason}`,
        `# original: ${unit.text ?? ''}`,
      ],
      commands: 0,
    };
  }
  return { lines: out.lines, commands: out.commands };
}

/** Emit one parsed unit. Pure; never throws except on internal bugs. */
export function emitParsedUnit(
  unit: ParsedUnit,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): UnitEmit {
  switch (unit.kind) {
    case 'comment':
      return { lines: [unit.text], commands: 0 };
    case 'passthrough':
      return { lines: [unit.text], commands: 1 };
    case 'unsupported': {
      const lines = [`# [cb2pdraw] line ${lineNo}: skipped (${unit.code}) ${unit.reason}`];
      if (unit.hint) lines.push(`# hint: ${unit.hint}`);
      lines.push(`# original: ${unit.text}`);
      return { lines, commands: 0 };
    }
    case 'normal':
      return resolveSpawn(unit, lineNo, emitNormal(unit, lineNo, diags, opts, randomState));
    case 'conditional':
      return resolveSpawn(
        unit,
        lineNo,
        emitConditional(unit, lineNo, diags, opts, randomState),
      );
    case 'parameter':
      return resolveSpawn(unit, lineNo, emitParameter(unit, lineNo, diags, opts, randomState));
  }
}

/**
 * Emit one parsed unit with header comment and inline diagnostic comments.
 * expression-parse failures degrade the whole command to comments (never
 * crash — spec §0/§8).
 */
export function emitUnit(
  unit: ParsedUnit,
  lineNo: number,
  diags: Diagnostic[],
  opts: EmitOptions,
  randomState: RandomState,
): UnitEmit {
  const mark = diags.length;
  let res: UnitEmit;
  try {
    res = emitParsedUnit(unit, lineNo, diags, opts, randomState);
  } catch (err) {
    if (err instanceof ExprParseError) {
      pushDiag(
        diags,
        lineNo,
        DIAG.EXPR_PARSE,
        'warning',
        `expression parse error: ${err.message}`,
      );
      const text = 'text' in unit ? unit.text : '';
      return {
        lines: [
          `# [cb2pdraw] line ${lineNo}: UNTRANSLATED — expression parse error`,
          `# original: ${text}`,
        ],
        commands: 0,
      };
    }
    throw err;
  }
  const isSpawn =
    unit.kind === 'normal' || unit.kind === 'conditional' || unit.kind === 'parameter';
  if (isSpawn && res.commands > 0) {
    const extra: string[] = [];
    for (let i = mark; i < diags.length; i++) {
      const d = diags[i]!;
      extra.push(`# [cb2pdraw:${d.code}] ${d.message}`);
    }
    res.lines = [`# [cb2pdraw] line ${lineNo}: ${unit.text ?? ''}`, ...extra, ...res.lines];
  }
  return res;
}
