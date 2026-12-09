/**
 * cb2pdraw workbench — DOM wiring only.
 *
 * Every piece of transpile/format/highlight logic lives in ./lib (pure,
 * testable, DOM-free); this file just glues the DOM to that library. All
 * dynamic text is inserted via textContent (never innerHTML), so copied
 * output is byte-identical to the transpiler result and untrusted input can
 * never inject markup.
 */
import { PRESETS, type Preset } from './lib/presets.js';
import { compile, DEFAULT_SEED, type CompileOutcome, type CompileMode, type OutputFormat } from './lib/compile.js';
import { highlightLine } from './lib/highlight.js';
import type { Diagnostic } from '../core/index.js';

const PARTICLE_VIEWER_URL = 'https://nekows.github.io/ParticleViewer/';
const DEBOUNCE_MS = 60;
const FLASH_MS = 1400;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

const modeSelect = el<HTMLSelectElement>('mode-select');
const seedInput = el<HTMLInputElement>('seed-input');
const formatToggle = el<HTMLDivElement>('format-toggle');
const presetRow = el<HTMLDivElement>('preset-row');

const importBtn = el<HTMLButtonElement>('import-btn');
const clearBtn = el<HTMLButtonElement>('clear-btn');
const editorShell = el<HTMLDivElement>('editor-shell');
const gutterEl = el<HTMLDivElement>('gutter');
const sourceEl = el<HTMLTextAreaElement>('input');
const dropVeil = el<HTMLDivElement>('drop-veil');
const fileInput = el<HTMLInputElement>('file-input');
const lineCounter = el<HTMLSpanElement>('line-counter');
const commandCounter = el<HTMLSpanElement>('command-counter');

const copyBtn = el<HTMLButtonElement>('copy-btn');
const viewerBtn = el<HTMLButtonElement>('viewer-btn');
const downloadBtn = el<HTMLButtonElement>('download-btn');
const outputEl = el<HTMLPreElement>('output');

const badgeCommands = el<HTMLSpanElement>('badge-commands');
const badgeErrors = el<HTMLSpanElement>('badge-errors');
const badgeWarnings = el<HTMLSpanElement>('badge-warnings');
const badgePass = el<HTMLSpanElement>('badge-pass');
const diagList = el<HTMLUListElement>('diag-list');

const state = {
  mode: 'faithful' as CompileMode,
  seed: DEFAULT_SEED,
  format: 'A' as OutputFormat,
};

let lastOutcome: CompileOutcome | null = null;
let debounceTimer: number | undefined;

/* ---------------------------------------------------------------- output */

function renderOutput(text: string): void {
  outputEl.replaceChildren();
  if (text.trim() === '') {
    const placeholder = document.createElement('span');
    placeholder.className = 'output-placeholder';
    placeholder.textContent =
      'Output appears here — type MOD commands on the left, drop a file, or load a preset.';
    outputEl.appendChild(placeholder);
    return;
  }
  for (const line of text.split('\n')) {
    const row = document.createElement('div');
    row.className = 'out-line';
    for (const seg of highlightLine(line)) {
      const span = document.createElement('span');
      span.className = `hl-${seg.cls}`;
      span.textContent = seg.text;
      row.appendChild(span);
    }
    outputEl.appendChild(row);
  }
}

/* --------------------------------------------------------- diagnostics */

function renderBadges(outcome: CompileOutcome, source: string): void {
  badgeCommands.textContent = `${outcome.commandCount} commands`;
  badgeErrors.textContent = `${outcome.errorCount} errors`;
  badgeErrors.classList.toggle('bad', outcome.errorCount > 0);
  badgeWarnings.textContent = `${outcome.warningCount} warnings`;
  badgeWarnings.classList.toggle('warny', outcome.warningCount > 0);
  if (source.trim() === '') {
    badgePass.textContent = 'STANDBY';
    badgePass.className = 'badge badge-pass standby';
  } else if (outcome.errorCount === 0) {
    badgePass.textContent = 'PASS';
    badgePass.className = 'badge badge-pass pass';
  } else {
    badgePass.textContent = 'FAIL';
    badgePass.className = 'badge badge-pass fail';
  }
}

function renderDiagnostics(diagnostics: Diagnostic[]): void {
  diagList.replaceChildren();
  if (diagnostics.length === 0) {
    const li = document.createElement('li');
    li.className = 'diag-empty';
    li.textContent = 'No diagnostics — output is clean.';
    diagList.appendChild(li);
    return;
  }
  for (const d of diagnostics) {
    const li = document.createElement('li');
    li.className = 'diag-item';
    li.title = 'Jump to the source line';

    const level = document.createElement('span');
    level.className = d.severity === 'warning' ? 'lvl warn' : 'lvl info';
    level.textContent = d.severity === 'warning' ? 'WARN' : 'INFO';

    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = `[${d.code}]`;

    const line = document.createElement('span');
    line.className = 'line';
    line.textContent = `Line ${d.line}`;

    const msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = d.message;

    li.append(level, code, line, msg);
    li.addEventListener('click', () => gotoSourceLine(d.line));
    diagList.appendChild(li);
  }
}

/* -------------------------------------------------------------- compile */

function runCompile(): void {
  const source = sourceEl.value;
  const outcome = compile(source, { mode: state.mode, seed: state.seed, format: state.format });
  lastOutcome = outcome;
  renderOutput(outcome.output);
  renderBadges(outcome, source);
  renderDiagnostics(outcome.diagnostics);
  lineCounter.textContent = `${source === '' ? 0 : source.split('\n').length} lines`;
  commandCounter.textContent = `${outcome.commandCount} commands`;
  updateGutter();
}

function scheduleCompile(): void {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(runCompile, DEBOUNCE_MS);
}

/* --------------------------------------------------------------- gutter */

function updateGutter(): void {
  const count = sourceEl.value === '' ? 1 : sourceEl.value.split('\n').length;
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= count; i++) {
    const row = document.createElement('div');
    row.textContent = String(i);
    frag.appendChild(row);
  }
  gutterEl.replaceChildren(frag);
  syncGutterScroll();
}

function syncGutterScroll(): void {
  gutterEl.scrollTop = sourceEl.scrollTop;
}

sourceEl.addEventListener('scroll', syncGutterScroll);

function gotoSourceLine(lineNo: number): void {
  const lines = sourceEl.value.split('\n');
  const idx = Math.min(Math.max(lineNo, 1), lines.length) - 1;
  const before = lines.slice(0, idx);
  const start = before.reduce((sum, line) => sum + line.length + 1, 0);
  const end = start + (lines[idx] ?? '').length;
  sourceEl.focus();
  sourceEl.setSelectionRange(start, end);
  const lineHeight = Number.parseFloat(getComputedStyle(sourceEl).lineHeight);
  const target = idx * (Number.isFinite(lineHeight) ? lineHeight : 20) - sourceEl.clientHeight / 3;
  sourceEl.scrollTop = Math.max(0, target);
  syncGutterScroll();
}

/* -------------------------------------------------------------- presets */

function setActivePreset(id: string | null): void {
  for (const btn of Array.from(presetRow.querySelectorAll('button'))) {
    btn.classList.toggle('active', btn.dataset.preset === id);
  }
}

function loadPreset(preset: Preset): void {
  sourceEl.value = preset.source;
  setActivePreset(preset.id);
  scheduleCompile();
}

for (const preset of PRESETS) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn';
  btn.textContent = preset.label;
  btn.title = preset.hint;
  btn.dataset.preset = preset.id;
  btn.addEventListener('click', () => loadPreset(preset));
  presetRow.appendChild(btn);
}

/* ------------------------------------------------------------ input api */

sourceEl.addEventListener('input', () => {
  setActivePreset(null);
  scheduleCompile();
});

function updateFromFile(text: string, name: string): void {
  sourceEl.value = text;
  setActivePreset(null);
  runCompile();
  lineCounter.title = `loaded ${name}`;
}

async function loadFile(file: File): Promise<void> {
  updateFromFile(await file.text(), file.name);
}

importBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('click', () => {
  fileInput.value = ''; // allow re-importing the same file
});

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void loadFile(file);
});

clearBtn.addEventListener('click', () => {
  sourceEl.value = '';
  setActivePreset(null);
  lineCounter.title = '';
  runCompile();
  sourceEl.focus();
});

/* ----------------------------------------------------------- drag-drop */

editorShell.addEventListener('dragover', (event) => {
  event.preventDefault();
  document.body.classList.add('dragging');
  dropVeil.hidden = false;
});

editorShell.addEventListener('dragleave', (event) => {
  const related = event.relatedTarget;
  if (related instanceof Node && editorShell.contains(related)) return;
  document.body.classList.remove('dragging');
  dropVeil.hidden = true;
});

editorShell.addEventListener('drop', (event) => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  dropVeil.hidden = true;
  const file = event.dataTransfer?.files?.[0];
  if (file) void loadFile(file);
});

/* ------------------------------------------------- toolbar: mode/seed/fmt */

modeSelect.addEventListener('change', () => {
  state.mode = modeSelect.value === 'optimized' ? 'optimized' : 'faithful';
  runCompile();
});

seedInput.addEventListener('input', () => {
  const parsed = Number.parseInt(seedInput.value, 10);
  state.seed = Number.isFinite(parsed) ? parsed : DEFAULT_SEED;
  scheduleCompile();
});

for (const btn of Array.from(formatToggle.querySelectorAll('button'))) {
  btn.addEventListener('click', () => {
    state.format = btn.dataset.format === 'B' ? 'B' : 'A';
    for (const other of Array.from(formatToggle.querySelectorAll('button'))) {
      other.classList.toggle('active', other === btn);
    }
    runCompile();
  });
}

/* ---------------------------------------------------- output actions */

const flashTimers = new Map<HTMLButtonElement, number>();

function flash(btn: HTMLButtonElement, text: string, failed = false): void {
  const original = btn.dataset.label ?? btn.textContent ?? '';
  btn.dataset.label = original;
  btn.textContent = text;
  btn.classList.toggle('failed', failed);
  window.clearTimeout(flashTimers.get(btn));
  flashTimers.set(
    btn,
    window.setTimeout(() => {
      btn.textContent = original;
      btn.classList.remove('failed');
    }, FLASH_MS),
  );
}

copyBtn.addEventListener('click', () => {
  const text = lastOutcome?.output ?? '';
  navigator.clipboard
    .writeText(text)
    .then(() => flash(copyBtn, '✓ Copied'))
    .catch(() => flash(copyBtn, 'Copy failed', true));
});

viewerBtn.addEventListener('click', () => {
  const text = lastOutcome?.output ?? '';
  const open = () => window.open(PARTICLE_VIEWER_URL, '_blank', 'noopener');
  navigator.clipboard.writeText(text).then(open, open);
});

downloadBtn.addEventListener('click', () => {
  const text = lastOutcome?.output ?? '';
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'cb2pdraw-output.mcfunction';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
});

/* ----------------------------------------------------------------- boot */

const bootPreset = PRESETS.find((preset) => preset.id === 'mixed');
if (bootPreset) loadPreset(bootPreset);
else runCompile();