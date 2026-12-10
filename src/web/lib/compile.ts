/**
 * Compile orchestration for the web workbench: core transpile + output-format
 * conversion + diagnostics badge aggregation.
 *
 * Pure module — no DOM, no Node APIs (importable from Vitest).
 */

import { transpileDetailed, type Diagnostic } from '../../core/index.js';
import { toSingleLine } from './format.js';

export type CompileMode = 'faithful' | 'optimized';
export type OutputFormat = 'A' | 'B';

export interface CompileOptions {
  /** Transpiler mode: 'faithful' = brute-force 3D grid, byte-faithful shapes;
   *  'optimized' = simplification + CSE + provably-safe surface reduction. */
  mode: CompileMode;
  /** Deterministic seed for random(). */
  seed: number;
  /** 'A' = multi-line with continuations/comments; 'B' = single-line, comments stripped. */
  format: OutputFormat;
}

export interface CompileOutcome {
  /** mcfunction text after output-format conversion. */
  output: string;
  /** Raw transpiler output before format conversion. */
  raw: string;
  diagnostics: Diagnostic[];
  unitCount: number;
  commandCount: number;
  /** Count of `error`-severity diagnostics (core currently emits none; kept
   *  structural so the UI badge model stays forward-compatible). */
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

export const DEFAULT_SEED = 20240613;

export function compile(source: string, options: CompileOptions): CompileOutcome {
  const result = transpileDetailed(source, { mode: options.mode, seed: options.seed });
  const output = options.format === 'B' ? toSingleLine(result.output) : result.output;

  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const diagnostic of result.diagnostics) {
    // Core's Severity is 'warning' | 'info'; the cast keeps the error bucket
    // meaningful if an 'error' severity is ever introduced upstream.
    const severity = diagnostic.severity as string;
    if (severity === 'error') errorCount += 1;
    else if (severity === 'warning') warningCount += 1;
    else infoCount += 1;
  }

  return {
    output,
    raw: result.output,
    diagnostics: result.diagnostics,
    unitCount: result.unitCount,
    commandCount: result.commandCount,
    errorCount,
    warningCount,
    infoCount,
  };
}