/**
 * Diagnostic and result types shared by the whole core pipeline.
 * See docs/pdraw-target-spec.md §8 for the stable diagnostic code catalog.
 */

export type Severity = 'warning' | 'info';

export interface Diagnostic {
  /** 1-based source line number. */
  line: number;
  /** Stable code, e.g. 'W-COUNT0'. Codes are append-only (spec §12). */
  code: string;
  severity: Severity;
  message: string;
}

export interface TranspileOptions {
  /** Default 'faithful'. 'optimized' enables the benchmark optimizations:
   *  algebraic simplification, dead-state elimination, bare-alias namespace
   *  migration (sample./particle. fields) and surface-cut boundary clipping. */
  mode?: 'faithful' | 'optimized';
  /** Seed for deterministic random() translation. Default 20240613. */
  seed?: number;
}

export interface TranspileResult {
  /** Full transpiled .mcfunction text. */
  output: string;
  /** All collected diagnostics, in source order. */
  diagnostics: Diagnostic[];
  /** Number of parsed input lines that produced a unit (command/comment/passthrough). */
  unitCount: number;
  /** Number of executable /pdraw units emitted (multi-line emitters count as one). */
  commandCount: number;
}

/** Diagnostic codes used by the core (spec §8). Append-only; never reuse. */
export const DIAG = {
  UNSUPPORTED_FAMILY: 'W-UNSUPPORTED-FAMILY',
  ARGPARSE: 'W-ARGPARSE',
  ARGTAIL: 'W-ARGTAIL',
  POSARITY: 'W-POSARITY',
  COUNT0: 'W-COUNT0',
  COUNTCLAMP: 'W-COUNTCLAMP',
  NSTEP: 'W-NSTEP',
  REVERSE: 'W-REVERSE',
  GRIDBIG: 'W-GRIDBIG',
  GRIDHUGE: 'W-GRIDHUGE',
  GREl: 'W-GRel',
  GATED: 'W-GATED',
  AGE0: 'W-AGE0',
  AGEINF: 'W-AGEINF',
  TEXTURE: 'W-TEXTURE',
  PID: 'W-PID',
  GROUP: 'W-GROUP',
  GROUPMUT: 'W-GROUPMUT',
  UNKNOWN_ID: 'W-UNKNOWN-ID',
  TUPLE_ARITY: 'W-TUPLE-ARITY',
  BROADCAST: 'W-BROADCAST',
  EXPR_PARSE: 'W-EXPR-PARSE',
  REC_FIELD: 'W-REC-FIELD',
  RO_T: 'W-RO-T',
  DESTROY: 'W-DESTROY',
  NOPOS: 'W-NOPOS',
  RGBA_IGNORED: 'W-RGBA-IGNORED',
  RANDOM: 'W-RANDOM',
  PASSTHROUGH: 'I-PASSTHROUGH',
  CONT: 'W-CONT',
  OPTIMIZED_MODE: 'I-MODE-OPTIMIZED',
  /** Reserved for retired/deprecated MOD subcommand handling (spec §11 note); currently unused. */
  RETIRE: 'I-RETIRE',
  /** Flat speedExpression user-local variable assigned from particle-stage
   *  fields (x/y/z, dx/dy/dz, dis/s1/s2, age/life/progress): emitter `update { }`
   *  evaluates once per tick, not per particle, so the value is approximated
   *  to constant 0 (spec §7.3 / pd command-v2-design §4.3 stage rules). */
  PARTICLE_STATE: 'W-PARTICLE-STATE',
} as const;