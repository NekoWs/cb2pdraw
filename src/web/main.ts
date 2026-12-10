/**
 * cb2pdraw 工作台 — 仅负责 DOM 接线。
 *
 * 所有转译/格式化/高亮逻辑都在 ./lib（纯函数、可测试、不碰 DOM）；
 * ./lib/shell.ts 另外提供纯 UI 助手（种子解析、状态与徽章标签、行号计数）。
 * 本文件只把 DOM 事件-glue-到这些库上。
 *
 * 界面语言为中文（见 index.html 的 lang="zh-CN"）。所有动态文本都通过
 * textContent 插入（绝不使用 innerHTML），因此复制出的结果与转译器输出
 * 逐字节一致，不可信输入也无法注入任何标记。
 */
import { PRESETS, type Preset } from './lib/presets.js';
import {
  compile,
  DEFAULT_SEED,
  type CompileOutcome,
  type CompileMode,
  type OutputFormat,
} from './lib/compile.js';
import { highlightLine } from './lib/highlight.js';
import {
  badgeLabels,
  commandCountLabel,
  diagLabel,
  gutterCount,
  lineCountLabel,
  parseSeed,
  statusOf,
} from './lib/shell.js';
import type { Diagnostic } from '../core/index.js';

const PARTICLE_VIEWER_URL = 'https://nekows.github.io/ParticleViewer/';
const DEBOUNCE_MS = 60;
const FLASH_MS = 1400;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

/* ------------------------------------------------------- element handles */

const modeSelect = el<HTMLSelectElement>('mode-select');
const formatToggle = el<HTMLDivElement>('format-toggle');
const presetRow = el<HTMLDivElement>('preset-row');

const seedControl = el<HTMLDivElement>('seed-control');
const seedBtn = el<HTMLButtonElement>('seed-btn');
const seedPopover = el<HTMLDivElement>('seed-popover');
const seedInput = el<HTMLInputElement>('seed-input');
const seedValue = el<HTMLSpanElement>('seed-value');
const seedReset = el<HTMLButtonElement>('seed-reset');
const seedApply = el<HTMLButtonElement>('seed-apply');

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
const outputScroll = el<HTMLDivElement>('output-scroll');
const outputGutter = el<HTMLDivElement>('output-gutter');
const outputLineCounter = el<HTMLSpanElement>('output-line-counter');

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
      '输出将显示在这里 — 在左侧输入 MOD 指令、拖入文件，或点击上方示例。';
    outputEl.appendChild(placeholder);
  } else {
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
  updateOutputGutter(text);
}

function fillGutter(gutter: HTMLDivElement, count: number): void {
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= count; i++) {
    const row = document.createElement('div');
    row.textContent = String(i);
    frag.appendChild(row);
  }
  gutter.replaceChildren(frag);
}

function updateOutputGutter(text: string): void {
  fillGutter(outputGutter, gutterCount(text));
  syncOutputGutterScroll();
}

function syncOutputGutterScroll(): void {
  outputGutter.scrollTop = outputScroll.scrollTop;
}

outputScroll.addEventListener('scroll', syncOutputGutterScroll);

/* ------------------------------------------------- badges & diagnostics */

function renderBadges(outcome: CompileOutcome, source: string): void {
  const labels = badgeLabels(outcome.commandCount, outcome.errorCount, outcome.warningCount);
  badgeCommands.textContent = labels.commands;
  badgeErrors.textContent = labels.errors;
  badgeErrors.classList.toggle('bad', outcome.errorCount > 0);
  badgeWarnings.textContent = labels.warnings;
  badgeWarnings.classList.toggle('warny', outcome.warningCount > 0);
  const status = statusOf(source, outcome.errorCount, outcome.commandCount);
  badgePass.textContent = status.label;
  badgePass.className = `badge badge-pass ${status.key}`;
}

function renderDiagnostics(diagnostics: Diagnostic[]): void {
  diagList.replaceChildren();
  if (diagnostics.length === 0) {
    const li = document.createElement('li');
    li.className = 'diag-empty';
    li.textContent = '无诊断信息 — 输出干净。';
    diagList.appendChild(li);
    return;
  }
  for (const d of diagnostics) {
    const li = document.createElement('li');
    li.className = 'diag-item';
    li.title = `跳转到源码第 ${d.line} 行`;

    const level = document.createElement('span');
    level.className = d.severity === 'warning' ? 'lvl warn' : 'lvl info';
    level.textContent = diagLabel(d.severity);

    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = `[${d.code}]`;

    const line = document.createElement('span');
    line.className = 'line';
    line.textContent = `第 ${d.line} 行`;

    const msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = d.message;

    li.append(level, code, line, msg);
    li.addEventListener('click', () => gotoSourceLine(d.line));
    diagList.appendChild(li);
  }
}

/* --------------------------------------------------------------- compile */

function runCompile(): void {
  const source = sourceEl.value;
  const outcome = compile(source, { mode: state.mode, seed: state.seed, format: state.format });
  lastOutcome = outcome;
  renderOutput(outcome.output);
  renderBadges(outcome, source);
  renderDiagnostics(outcome.diagnostics);
  lineCounter.textContent = lineCountLabel(source === '' ? 0 : gutterCount(source));
  commandCounter.textContent = commandCountLabel(outcome.commandCount);
  outputLineCounter.textContent = lineCountLabel(gutterCount(outcome.output));
  updateGutter();
}

function scheduleCompile(): void {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(runCompile, DEBOUNCE_MS);
}

/* ---------------------------------------------------------------- gutter */

function updateGutter(): void {
  fillGutter(gutterEl, gutterCount(sourceEl.value));
  syncGutterScroll();
}

function syncGutterScroll(): void {
  gutterEl.scrollTop = sourceEl.scrollTop;
}

sourceEl.addEventListener('scroll', syncGutterScroll);

/** Select + scroll to a source line and briefly flash its gutter number. */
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
  flashGutterLine(idx);
}

function flashGutterLine(idx: number): void {
  const row = gutterEl.children[idx];
  if (!(row instanceof HTMLElement)) return;
  row.classList.remove('goto-flash');
  void row.offsetWidth; // restart the animation even on a repeat jump
  row.classList.add('goto-flash');
  window.setTimeout(() => row.classList.remove('goto-flash'), FLASH_MS);
}

/* ---------------------------------------------------------------- presets */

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
  lineCounter.title = `已加载 ${name}`;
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

/* ------------------------------------------------- toolbar: mode/format */

modeSelect.addEventListener('change', () => {
  state.mode = modeSelect.value === 'optimized' ? 'optimized' : 'faithful';
  runCompile();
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

/* ------------------------------------------------------- seed popover */

function setSeedPopover(open: boolean): void {
  seedPopover.hidden = !open;
  seedBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    seedInput.value = String(state.seed);
    seedInput.classList.remove('invalid');
    seedInput.focus();
    seedInput.select();
  }
}

function syncSeedLabel(): void {
  seedValue.textContent = String(state.seed);
}

function applySeedFromInput(): void {
  const parsed = parseSeed(seedInput.value);
  if (parsed === undefined) {
    seedInput.classList.add('invalid');
    seedInput.focus();
    return;
  }
  state.seed = parsed;
  syncSeedLabel();
  seedInput.classList.remove('invalid');
  setSeedPopover(false);
  runCompile();
}

seedBtn.addEventListener('click', () => {
  setSeedPopover(seedPopover.hidden);
});

seedApply.addEventListener('click', applySeedFromInput);

seedInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    applySeedFromInput();
  }
});

seedReset.addEventListener('click', () => {
  seedInput.value = String(DEFAULT_SEED);
  state.seed = DEFAULT_SEED;
  syncSeedLabel();
  seedInput.classList.remove('invalid');
  runCompile();
});

seedPopover.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.stopPropagation();
    setSeedPopover(false);
    seedBtn.focus();
  }
});

document.addEventListener('pointerdown', (event) => {
  if (seedPopover.hidden) return;
  const target = event.target;
  if (target instanceof Node && seedControl.contains(target)) return;
  setSeedPopover(false);
});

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
    .then(() => flash(copyBtn, '✓ 已复制'))
    .catch(() => flash(copyBtn, '复制失败', true));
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

syncSeedLabel();
const bootPreset = PRESETS.find((preset) => preset.id === 'mixed');
if (bootPreset) loadPreset(bootPreset);
else runCompile();