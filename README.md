# cb2pdraw

Standalone TypeScript transpiler from legacy particle MOD command lines
(`ColorBlock` `/particleex` concatenated subcommands and `ExParticle`
`/particlex` hyphenated families) to [ParticleDrawing](https://github.com/lxsgaming/VulcanCalibrator)
`/pdraw` mcfunction command blocks.

- **Spec-first**: `docs/pdraw-target-spec.md` (v1.3.2) is the source of truth.
  Any codegen text change goes through a spec edit + version bump + golden
  revalidation (spec §12). Diagnostic codes are stable and append-only.
- **Deterministic**: fixed default seed `20240613`; the same input always
  produces the same output byte-for-byte.
- **Integration gate passed**: generated golden output was validated with
  ParticleViewer's headless renderer (`tools/render.ts --validate-only`)
  with 0 errors (spec §10.3). ParticleDrawing and ParticleViewer trees are
  strictly read-only references.

## Architecture

```
src/
  core/            pure TypeScript — no Node/DOM APIs
    index.ts         transpile() / transpileDetailed() orchestration
    commands.ts      lexer, line classifier, per-family parsers, IR units
    expr.ts          MOD expression language: lexer, parser, tuples,
                     constant evaluation, pdraw formula translator
    codegen.ts       /pdraw emitter (normal / conditional-grid / streaming
                     parameter / tick-parameter units, diagnostics-as-comments)
    diagnostics.ts   stable diagnostic code catalog (DIAG.*)
    format.ts        number formatting helpers
  cli/             thin CLI wrapper (exit codes 0/1/2, --json mode)
  web/             browser workbench — pure logic in lib/, DOM wiring in
                   main.ts, theme in styles.css, Vite entry index.html
docs/
  pdraw-target-spec.md   the normative spec (v1.3.2)
fixtures/
  sample.mcfunction      57-line fixture exercising every diagnostic path
tests/                   Vitest suites (parser, expressions, codegen,
                         diagnostic catalog, golden output lock, web lib)
```

Data flow: `input text → lexArgs/parseInputLine → ParsedUnit IR → translateExpr
/ static extraction → emitter lines → joined mcfunction text`, with every
diagnostic emitted both in the structured result and as an in-file comment
annotation (`# [cb2pdraw:W-CODE] message`).

## Build & test

```sh
npm install
npm run build          # build:core (tsc → dist/) + build:web (Vite → dist-web/)
npm run build:core     # tsc → dist/             (CLI / library)
npm run build:web      # vite build → dist-web/  (web workbench, base './')
npm run typecheck:web  # strict DOM typecheck of src/web (no emit)
npm run dev:web        # Vite dev server for the workbench
npm test               # vitest run — 152 tests, 6 suites
```

The golden suite locks: unit/command counts, the exact header line,
byte-identical reruns, the 32 KB single-command argv limit, emitter grammar,
and the full diagnostic-code census for `fixtures/sample.mcfunction`.

## CLI usage

```
cb2pdraw <input.mcfunction> [options]
cb2pdraw - [options]        (read script from stdin)

  -o, --out <file>   write output to <file> (default: stdout)
  --mode <mode>      'faithful' (default) or 'optimized' (reserved, identical)
  --seed <n>         deterministic seed for random() (default 20240613)
  --json             print TranspileResult JSON instead of mcfunction text
  -h, --help         show this help
```

Exit codes: `0` success (no warnings), `1` completed with warnings,
`2` usage or I/O error.

Example:

```sh
node dist/cli/index.js fixtures/sample.mcfunction --out out.mcfunction
```

## Web workbench

A dependency-free (no UI framework) static compiler workbench for trying the
transpiler in the browser: paste or drop MOD command lines, pick mode/seed,
and get live `/pdraw` output with diagnostics.

```sh
npm run dev:web        # http://localhost:5173
npm run build:web      # static site → dist-web/ (open index.html directly)
```

- **Toolbar**: mode (`faithful`/`optimized`), seed, output-format toggle —
  Mode A keeps the multi-line `\` continuations + `#` header
  (ParticleViewer-readable), Mode B flattens every command to a single line
  and strips comments — plus five built-in presets (spiral curve, velocity
  particles, color/alpha, multi-line mixed, tick gravity), all transpiling
  with zero errors.
- **Input panel**: line gutter, drag-and-drop / file import, clear, line and
  command counters.
- **Output panel**: ~60 ms debounced highlighting (pdraw keywords,
  `sample.*` / `time.*` / `particle.*` namespaces, numbers, comments —
  read-only and copy-safe), Copy result / Copy & open ParticleViewer /
  Download .mcfunction.
- **Diagnostics drawer**: command / error / warning badges with a PASS/FAIL
  gate; every diagnostic is clickable to jump to its source line.

Pure logic (formatting, highlighting, presets, compile wrapper) lives in
`src/web/lib/` and is covered by `tests/web.test.ts` without a DOM.

### GitHub Pages deployment

`.github/workflows/deploy-pages.yml` builds and deploys `dist-web/` on every
push to `main` (and via workflow_dispatch). To enable it once:

1. Push the repository to GitHub.
2. In **Settings → Pages**, set **Source** to **GitHub Actions**.
3. Push to `main` (or trigger the workflow manually) — the site is published
   at `https://<user>.github.io/<repo>/`.

## Diagnostics

Every diagnostic carries a stable code (`W-*` warning / `I-*` info) and a
line number; see `docs/pdraw-target-spec.md` §8 for the full catalog and
semantics. Key behaviors:

- Unsafe constructs degrade with a warning instead of failing (e.g.
  `W-UNSUPPORTED-FAMILY`, `W-GRel`, `W-DESTROY`).
- Impossible-to-represent states are skipped with an explanatory comment
  (`W-COUNT0`, `W-REVERSE`, `W-NSTEP`, `W-GRIDHUGE`).
- Nothing is ever emitted that ParticleViewer would reject; unsupported
  shapes become comments, never broken commands.

## Library use

```ts
import { transpileDetailed } from 'cb2pdraw/core';

const result = transpileDetailed(sourceText, { mode: 'faithful', seed: 20240613 });
// result.output     — mcfunction text (header + units)
// result.diagnostics — Diagnostic[] with stable codes
// result.unitCount / result.commandCount
```