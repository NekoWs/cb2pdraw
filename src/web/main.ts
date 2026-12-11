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
import { toSingleLine } from './lib/format.js';
import { buildParticleViewerUrl } from './lib/viewer-link.js';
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

const DEBOUNCE_MS = 60;
const FLASH_MS = 1400;
const IMPORT_FILE_EXTENSION = /\.(mcfunction|txt)$/i;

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
const seedError = el<HTMLParagraphElement>('seed-error');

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
const viewerEditorBtn = el<HTMLButtonElement>('viewer-editor-btn');
const downloadBtn = el<HTMLButtonElement>('download-btn');
const outputActions = [copyBtn, viewerBtn, viewerEditorBtn, downloadBtn];
const outputEl = el<HTMLPreElement>('output');
const outputScroll = el<HTMLDivElement>('output-scroll');
const outputGutter = el<HTMLDivElement>('output-gutter');
const outputLineCounter = el<HTMLSpanElement>('output-line-counter');

const badgeCommands = el<HTMLSpanElement>('badge-commands');
const badgeErrors = el<HTMLSpanElement>('badge-errors');
const badgeWarnings = el<HTMLSpanElement>('badge-warnings');
const badgePass = el<HTMLSpanElement>('badge-pass');
const diagList = el<HTMLUListElement>('diag-list');
const notice = el<HTMLParagraphElement>('notice');

const state = {
  mode: 'faithful' as CompileMode,
  seed: DEFAULT_SEED,
  format: 'A' as OutputFormat,
};

let lastOutcome: CompileOutcome | null = null;
let debounceTimer: number | undefined;
let importVersion = 0;
let importedFileName: string | undefined;

/* ---------------------------------------------------------------- output */

function renderOutput(text: string): void {
  outputEl.replaceChildren();
  if (text.trim() === '') {
    const placeholder = document.createElement('span');
    placeholder.className = 'output-placeholder';
    placeholder.textContent =
      '输入源码后，转译结果会显示在这里。';
    outputEl.appendChild(placeholder);
  } else {
    const fragment = document.createDocumentFragment();
    for (const [index, line] of text.split('\n').entries()) {
      if (index > 0) fragment.append('\n');
      for (const seg of highlightLine(line)) {
        const span = document.createElement('span');
        span.className = `hl-${seg.cls}`;
        span.textContent = seg.text;
        fragment.appendChild(span);
      }
    }
    outputEl.appendChild(fragment);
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
    li.textContent = '无诊断信息';
    diagList.appendChild(li);
    return;
  }
  for (const d of diagnostics) {
    const li = document.createElement('li');
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'diag-item';
    jump.title = `跳转到源码第 ${d.line} 行`;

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

    jump.append(level, code, line, msg);
    jump.addEventListener('click', () => gotoSourceLine(d.line));
    li.appendChild(jump);
    diagList.appendChild(li);
  }
}

/* --------------------------------------------------------------- compile */

function runCompile(): void {
  window.clearTimeout(debounceTimer);
  debounceTimer = undefined;
  const source = sourceEl.value;
  const outcome = compile(source, { mode: state.mode, seed: state.seed, format: state.format });
  lastOutcome = outcome;
  renderOutput(outcome.output);
  renderBadges(outcome, source);
  renderDiagnostics(outcome.diagnostics);
  lineCounter.textContent = lineCountLabel(source === '' ? 0 : gutterCount(source));
  commandCounter.textContent = commandCountLabel(outcome.commandCount);
  outputLineCounter.textContent = lineCountLabel(outcome.output === '' ? 0 : gutterCount(outcome.output));
  for (const button of outputActions) {
    button.disabled = outcome.commandCount === 0;
  }
  updateGutter();
}

function scheduleCompile(): void {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(runCompile, DEBOUNCE_MS);
  // Keep every action reachable while the new buffer is awaiting compilation.
  const blank = sourceEl.value.trim() === '';
  for (const button of outputActions) button.disabled = blank;
}

function currentOutcome(): CompileOutcome | null {
  if (debounceTimer !== undefined) runCompile();
  return lastOutcome?.commandCount ? lastOutcome : null;
}

/* ---------------------------------------------------------------- gutter */

const sourceLineMirror = document.createElement('div');
sourceLineMirror.className = 'source-line-mirror';
sourceLineMirror.setAttribute('aria-hidden', 'true');
editorShell.appendChild(sourceLineMirror);

function updateGutter(): void {
  const lines = sourceEl.value.split('\n');
  fillGutter(gutterEl, lines.length);
  const fragment = document.createDocumentFragment();
  const rows = lines.map((line) => {
    const row = document.createElement('div');
    row.textContent = line || '\u00a0';
    fragment.appendChild(row);
    return row;
  });
  sourceLineMirror.style.width = `${sourceEl.clientWidth}px`;
  sourceLineMirror.appendChild(fragment);
  const heights = rows.map((row) => row.getBoundingClientRect().height);
  sourceLineMirror.replaceChildren();
  heights.forEach((height, index) => {
    (gutterEl.children[index] as HTMLElement).style.height = `${height}px`;
  });
  syncGutterScroll();
}

function syncGutterScroll(): void {
  gutterEl.scrollTop = sourceEl.scrollTop;
}

sourceEl.addEventListener('scroll', syncGutterScroll);
new ResizeObserver(updateGutter).observe(sourceEl);
void document.fonts.ready.then(updateGutter);

/** Select + scroll to a source line and briefly flash its gutter number. */
function gotoSourceLine(lineNo: number): void {
  const lines = sourceEl.value.split('\n');
  const idx = Math.min(Math.max(lineNo, 1), lines.length) - 1;
  const before = lines.slice(0, idx);
  const start = before.reduce((sum, line) => sum + line.length + 1, 0);
  const end = start + (lines[idx] ?? '').length;
  sourceEl.focus();
  sourceEl.setSelectionRange(start, end);
  const row = gutterEl.children[idx];
  if (!(row instanceof HTMLElement)) return;
  const target = row.offsetTop - sourceEl.clientHeight / 3;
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
    const active = btn.dataset.preset === id;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function loadPreset(preset: Preset): void {
  importVersion++;
  importedFileName = undefined;
  lineCounter.title = '';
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
  importVersion++;
  setActivePreset(null);
  scheduleCompile();
});

function updateFromFile(text: string, name: string): void {
  importedFileName = name;
  sourceEl.value = text;
  setActivePreset(null);
  runCompile();
  lineCounter.title = `已加载 ${name}`;
  showNotice(`已导入 ${name}`);
}

async function loadFile(file: File): Promise<void> {
  if (!IMPORT_FILE_EXTENSION.test(file.name)) {
    showNotice('请选择 .mcfunction 或 .txt 文件。');
    return;
  }
  const version = ++importVersion;
  try {
    const text = await file.text();
    if (version === importVersion) updateFromFile(text, file.name);
  } catch {
    if (version === importVersion) showNotice(`无法读取文件 ${file.name}`);
  }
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
  importVersion++;
  importedFileName = undefined;
  sourceEl.value = '';
  setActivePreset(null);
  lineCounter.title = '';
  runCompile();
  sourceEl.focus();
});

/* ----------------------------------------------------------- drag-drop */

editorShell.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  dropVeil.hidden = false;
});

editorShell.addEventListener('dragleave', (event) => {
  const related = event.relatedTarget;
  if (related instanceof Node && editorShell.contains(related)) return;
  dropVeil.hidden = true;
});

editorShell.addEventListener('drop', (event) => {
  dropVeil.hidden = true;
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  event.preventDefault();
  if (files.length > 1) {
    showNotice('请一次拖入一个 .mcfunction 或 .txt 文件。');
    return;
  }
  const file = files.item(0);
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
      other.setAttribute('aria-pressed', String(other === btn));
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
    setSeedInvalid(false);
    seedInput.focus();
    seedInput.select();
  }
}

function setSeedInvalid(invalid: boolean): void {
  seedInput.setAttribute('aria-invalid', String(invalid));
  seedError.hidden = !invalid;
}

function syncSeedLabel(): void {
  seedValue.textContent = String(state.seed);
}

function applySeedFromInput(): void {
  const parsed = parseSeed(seedInput.value);
  if (parsed === undefined) {
    setSeedInvalid(true);
    seedInput.focus();
    return;
  }
  state.seed = parsed;
  syncSeedLabel();
  setSeedInvalid(false);
  setSeedPopover(false);
  seedBtn.focus();
  runCompile();
}

seedBtn.addEventListener('click', () => {
  setSeedPopover(seedPopover.hidden);
});

seedApply.addEventListener('click', applySeedFromInput);
seedInput.addEventListener('input', () => setSeedInvalid(false));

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
  setSeedInvalid(false);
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
let noticeTimer: number | undefined;

function showNotice(message: string): void {
  notice.textContent = message;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { notice.textContent = ''; }, 4500);
}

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

copyBtn.addEventListener('click', async () => {
  const outcome = currentOutcome();
  if (!outcome) return;
  try {
    await navigator.clipboard.writeText(outcome.output);
    flash(copyBtn, '✓ 已复制');
    showNotice('结果已复制');
  } catch {
    flash(copyBtn, '复制失败', true);
    showNotice('无法访问剪贴板，可以选中输出并手动复制。');
  }
});

function openParticleViewer(mode: 'editor' | 'preview'): void {
  const outcome = currentOutcome();
  if (!outcome) return;
  let url: string;
  try {
    url = buildParticleViewerUrl(outcome.output, mode);
  } catch (error) {
    const reason = error instanceof RangeError ? '结果超出分享链接大小上限' : '无法生成分享链接';
    showNotice(`${reason}，请下载 .mcfunction 后导入 ParticleViewer。`);
    return;
  }
  window.open(url, '_blank', 'noopener');
}

viewerBtn.addEventListener('click', () => openParticleViewer('preview'));
viewerEditorBtn.addEventListener('click', () => openParticleViewer('editor'));

downloadBtn.addEventListener('click', () => {
  const outcome = currentOutcome();
  if (!outcome) return;
  const text = toSingleLine(outcome.raw);
  const blob = new Blob([text, '\n'], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = importedFileName
    ? `${importedFileName.replace(IMPORT_FILE_EXTENSION, '')}-pdraw.mcfunction`
    : 'cb2pdraw-output.mcfunction';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
});

/* ----------------------------------------------------------------- boot */

syncSeedLabel();
const bootPreset = PRESETS.find((preset) => preset.id === 'mixed');
if (bootPreset) loadPreset(bootPreset);
else runCompile();
