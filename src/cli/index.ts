#!/usr/bin/env node
/**
 * cb2pdraw CLI — thin wrapper over the pure core orchestrator.
 *
 * Usage:
 *   cb2pdraw <input.mcfunction> [-o out.mcfunction] [--mode faithful|optimized]
 *            [--json] [--seed <n>]
 *   cat input.mcfunction | cb2pdraw - > out.mcfunction
 *
 * Exit codes (spec §10):
 *   0 — success, diagnostics are info-only (or none)
 *   1 — transpile completed but produced at least one warning
 *   2 — usage or I/O error
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { transpileDetailed } from '../core/index.js';
import type { TranspileOptions, TranspileResult } from '../core/index.js';

const HELP = `cb2pdraw — translate ColorBlock/ExParticle particle commands to ParticleDrawing /pdraw

Usage:
  cb2pdraw <input.mcfunction> [options]
  cb2pdraw - [options]                  (read script from stdin)
  cb2pdraw [options]                    (no file argument also reads stdin)

Options:
  -o, --out <file>     write output to <file> (default: stdout)
  --mode <mode>        'faithful' (default) or 'optimized' (simplification + CSE + surface reduction)
  --seed <n>           deterministic seed for random() (default 20240613)
  --json               print TranspileResult JSON instead of mcfunction text
  -h, --help           show this help

Exit codes: 0 = success (no warnings), 1 = completed with warnings,
2 = usage or I/O error.`;

function fail(message: string): void {
  process.stderr.write(`cb2pdraw: ${message}\n`);
}

function main(argv: string[]): number {
  let input: string | null = null;
  let outPath: string | null = null;
  let mode: 'faithful' | 'optimized' = 'faithful';
  let json = false;
  let seed: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    if (a === '--mode') {
      const v = argv[++i];
      if (v !== 'faithful' && v !== 'optimized') {
        fail("--mode requires 'faithful' or 'optimized'");
        return 2;
      }
      mode = v;
      continue;
    }
    if (a === '--seed') {
      const v = argv[++i];
      const n = v === undefined ? Number.NaN : Number(v);
      if (!Number.isFinite(n)) {
        fail('--seed requires a finite number');
        return 2;
      }
      seed = n;
      continue;
    }
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '-o' || a === '--out') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('-')) {
        fail('-o requires an output path');
        return 2;
      }
      outPath = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') {
      fail(`unknown option: ${a}`);
      return 2;
    }
    if (input !== null) {
      fail('only one input file may be given');
      return 2;
    }
    input = a;
  }

  let source: string;
  try {
    if (input === null || input === '-') {
      source = readFileSync(0, 'utf8');
    } else {
      source = readFileSync(input, 'utf8');
    }
  } catch (e) {
    fail(`cannot read input: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  const options: TranspileOptions = { mode };
  if (seed !== undefined) options.seed = seed;

  let result: TranspileResult;
  try {
    result = transpileDetailed(source, options);
  } catch (e) {
    fail(`transpile failed: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  if (outPath !== null) {
    try {
      writeFileSync(outPath, result.output, 'utf8');
    } catch (e) {
      fail(`cannot write ${outPath}: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    if (outPath === null) process.stdout.write(result.output);
    for (const d of result.diagnostics) {
      process.stderr.write(`line ${d.line}: [${d.code}|${d.severity}] ${d.message}\n`);
    }
  }

  return result.diagnostics.some((d) => d.severity === 'warning') ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));