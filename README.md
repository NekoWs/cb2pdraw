# cb2pdraw

Standalone TypeScript transpiler from legacy particle MOD command lines
(`ColorBlock` `/particleex` concatenated subcommands and `ExParticle`
`/particlex` hyphenated families) to [ParticleDrawing](https://github.com/lxsgaming/VulcanCalibrator)
`/pdraw` mcfunction command blocks.

- **Spec-first**: `docs/pdraw-target-spec.md` (v1.6.0) defines the compiler contract.
  Any codegen text change goes through a spec edit + version bump + golden
  revalidation. Diagnostic codes are stable and append-only.
- **Deterministic**: fixed default seed `20240613`; the same input always
  produces the same output byte-for-byte.
- **Integration gate passed**: generated golden output was validated with
  ParticleViewer's headless renderer (`tools/render.ts --validate-only`)
  with 0 errors. ParticleDrawing and ParticleViewer trees are strictly read-only
  references.

## Architecture

```
src/
  core/            pure TypeScript — no Node/DOM APIs
    index.ts         transpile() / transpileDetailed() orchestration
    commands.ts      lexer, line classifier, per-family parsers, IR units
    expr.ts          MOD expression language: lexer, parser, tuples,
                     constant evaluation, pdraw formula translator
    codegen.ts       native emitter and compose lowering, formula bindings,
                     finite emission schedules and grid pruning
    surface-bounds.ts  conservative bounds for narrow grid surfaces
    formula-optimization.ts  shared expression detection and tree traversal
    diagnostics.ts   stable diagnostic code catalog (DIAG.*)
    format.ts        number formatting helpers
  cli/             thin CLI wrapper (exit codes 0/1/2, --json mode)
  web/             browser workbench — pure logic in lib/, DOM wiring in
                   main.ts, theme in styles.css, Vite entry index.html
docs/
  pdraw-target-spec.md   the normative spec (v1.6.0)
fixtures/
  sample.mcfunction      multi-family compilation and diagnostic fixture
tests/                   Vitest suites (parser, expressions, codegen,
                         diagnostic catalog, golden output lock, web lib)
```

Data flow: `input text → lexArgs/parseInputLine → ParsedUnit IR → formula lowering
and optimization → command lines → joined mcfunction text`, with every
diagnostic emitted both in the structured result and as an in-file comment
annotation (`# [cb2pdraw:W-CODE] message`).

## Build & test

After validating changes, commit the files for the current task and push the
current branch to its configured upstream. Honor requests to defer either step.

```sh
npm install
npm run build          # build:core (tsc → dist/) + build:web (Vite → dist-web/)
npm run build:core     # tsc → dist/             (CLI / library)
npm run build:web      # vite build → dist-web/  (web workbench, base './')
npm run typecheck:web  # strict DOM typecheck of src/web (no emit)
npm run dev:web        # Vite dev server for the workbench
npm test               # Vitest
npm run bench          # in-memory compilation benchmarks
```

The golden suite locks: unit/command counts, the exact header line,
byte-identical reruns, the 32 KB single-command argv limit, emitter grammar,
and the full diagnostic-code census for `fixtures/sample.mcfunction`.

The share compatibility suite uses Node.js 22.18+ and the actual ParticleViewer
decoder and parser. Check out ParticleViewer at `b3945c9` next to cb2pdraw and run
`npm ci` in ParticleViewer. Set `PARTICLE_VIEWER_CHECKOUT` if it lives elsewhere.
Run `npm test -- tests/particle-viewer-parity.test.ts` to run just this suite.
GitHub Actions checks out the pinned revision, and a standalone local checkout
skips the suite when neither a sibling checkout nor an explicit path is present.

## CLI usage

```
cb2pdraw <input.mcfunction> [options]
cb2pdraw - [options]        (read script from stdin)

  -o, --out <file>   write output to <file> (default: stdout)
  --mode <mode>      'faithful' (default) or 'optimized' (compose curves and exact grid pruning)
  --seed <n>         deterministic seed for random() (default 20240613)
  --json             print TranspileResult JSON instead of mcfunction text
  -h, --help         show this help
```

Exit codes: `0` success (no warnings), `1` completed with warnings,
`2` usage or I/O error.

## Web workbench

A static compiler workbench for trying the
transpiler in the browser: paste or drop MOD command lines, pick mode/seed,
and get live `/pdraw` output with diagnostics.

```sh
npm run dev:web        # http://localhost:5173
npm run build:web      # static site → dist-web/
npx vite preview       # serve the production files over HTTP
```

- **Toolbar**: the browser starts empty in optimized mode. Switch to faithful
  mode or set a deterministic seed here. The CLI and library still default to
  faithful mode.
- **Input panel**: paste commands, or drop or select an `.mcfunction` or `.txt`
  file. The diagnostic panel links warnings back to the corresponding lines.
  Compilation runs locally in a worker, with a main-thread fallback. Large
  outputs stay selectable as plain text to avoid building a DOM node per token.
- **Output panel**: open the current result in ParticleViewer's preview or editor
  using a compressed URL fragment, copy it, or download a Java datapack-compatible
  `.mcfunction` with one command per line. Downloads use `<input>-pdraw.mcfunction`
  when the input came from a file. Switching between readable and single-line
  results reuses the current compilation.

The compiler uses ParticleDrawing's native sampling, birth filters, movement,
particle state and removal. Tick parameters emit each sample once at the
requested pace. Dynamic RGBA keeps the original channel precision. Legacy
group labels and unconditional group removal use native emitter groups.

Both modes share compiled command plans for repeated placements within one
file. Line numbers, origins and diagnostics are generated per occurrence.
Programs consuming `random()` retain their file-wide call order.

Optimized mode folds finite constant arithmetic, removes short single-use
bindings, shares Gaussian seed calculations, and emits native `compose` curves
for eligible static `parameter` and `polarparameter` commands. It preserves
the original parameter samples and
can also remove empty grid layers or reduce a thin curved surface to one
candidate per column, preserving the original discrete birth height and
filter. Axis bounds can prune multiple layers when the remaining coordinates
are exactly reproducible. Grids that span multiple emission batches or
depend on sample identity or random values retain their original layout.

Pure logic (formatting, highlighting, compile wrapper) lives in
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
line number. See `docs/pdraw-target-spec.md` for the compiler contract and
semantics. Key behaviors:

- Unsupported constructs and approximations carry a diagnostic such as
  `W-UNSUPPORTED-FAMILY`, `W-GRel` or `W-SAMPLE-STATE`.
- Impossible-to-represent states are skipped with an explanatory comment
  (`W-COUNT0`, `W-REVERSE`, `W-NSTEP`, `W-GRIDHUGE`).
- Unsupported legacy commands become diagnostic comments. Unknown formula
  names and unsupported function signatures warn and use a zero fallback.
  Existing `pdraw` and `execute` lines pass through.

## Library use

```ts
import { transpileDetailed } from 'cb2pdraw/core';

const result = transpileDetailed(sourceText, { mode: 'faithful', seed: 20240613 });
// result.output     — mcfunction text (header + units)
// result.diagnostics — Diagnostic[] with stable codes
// result.unitCount / result.commandCount
```
