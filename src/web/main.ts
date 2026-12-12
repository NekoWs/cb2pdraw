/** DOM wiring. All command and diagnostic text is rendered as plain text. */
import type { CompileOutcome, CompileMode, OutputFormat } from './lib/compile.js';
import type { Job } from './compiler.worker.js';
import compilerUrl from './compiler.worker.ts?worker&url';
import { highlightLine } from './lib/highlight.js';
import { toSingleLine } from './lib/format.js';
import { buildParticleViewerUrl } from './lib/viewer-link.js';
import {
  DEFAULT_SEED, badgeLabels, diagLabel, gutterCount, lineCountLabel, parseSeed, statusOf,
} from './lib/shell.js';
import type { Diagnostic } from '../core/index.js';

const DEBOUNCE_MS = 50;
const FLASH_MS = 1400;
const IMPORT_FILE_EXTENSION = /\.(mcfunction|txt)$/i;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

/* ------------------------------------------------------- element handles */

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
const fileLabel = el<HTMLSpanElement>('filename');
const wrapBtn = el<HTMLButtonElement>('wrap-btn');

const copyBtn = el<HTMLButtonElement>('copy-btn');
const viewerBtn = el<HTMLButtonElement>('viewer-btn');
const viewerEditorBtn = el<HTMLButtonElement>('viewer-editor-btn');
const downloadBtn = el<HTMLButtonElement>('download-btn');
const outputActions = [copyBtn, viewerBtn, viewerEditorBtn, downloadBtn];
const outputEl = el<HTMLPreElement>('output');
const outputScroll = el<HTMLDivElement>('output-scroll');
const outputGutter = el<HTMLDivElement>('output-gutter');
const outputLineCounter = el<HTMLSpanElement>('output-line-counter');

const outputShell = el<HTMLDivElement>('output-shell');
const outputSize = el<HTMLSpanElement>('output-size');
const outputHint = el<HTMLSpanElement>('output-hint');
const outputDetail = el<HTMLSpanElement>('output-detail');
const diagToggle = el<HTMLButtonElement>('diag-toggle');
const elapsed = el<HTMLSpanElement>('elapsed');
const badgeInfo = el<HTMLSpanElement>('badge-info');
const badgeErrors = el<HTMLSpanElement>('badge-errors');
const badgeWarnings = el<HTMLSpanElement>('badge-warnings');
const badgePass = el<HTMLSpanElement>('badge-pass');
const diagList = el<HTMLUListElement>('diag-list');
const notice = el<HTMLParagraphElement>('notice');

const state = {
  mode: 'optimized' as CompileMode,
  seed: DEFAULT_SEED,
  format: 'A' as OutputFormat,
};

let lastOutcome: CompileOutcome | undefined;
let compact: string | undefined;
let importVersion = 0;
let importedFileName: string | undefined;

function compactOutput(outcome: CompileOutcome): string {
  return compact ??= toSingleLine(outcome.raw);
}

function updateOutput(): void {
  const outcome = lastOutcome;
  if (outcome) outcome.output = state.format === 'A' ? outcome.raw : compactOutput(outcome);
  const text = outcome?.output ?? '';
  const count = text ? gutterCount(text) : 0;
  outputShell.classList.toggle('empty', !text);
  outputHint.textContent = outcome ? '未生成命令' : '等待输入';
  outputDetail.textContent = outcome ? '切换到多行查看注释，或检查编译诊断' : '编辑源指令后自动生成 /pdraw 命令';
  // A span per token would turn a moderate import into hundreds of thousands
  // of DOM nodes. Keep the complete, selectable text for large buffers.
  const plain = text.length > 48_000 || count > 1500;
  outputShell.classList.toggle('plain', plain);
  if (plain) {
    outputEl.textContent = text;
  } else {
    const fragment = document.createDocumentFragment();
    for (const [index, line] of text.split('\n').entries()) {
      if (index > 0) fragment.append('\n');
      const number = document.createElement('span');
      number.className = 'line-number';
      number.dataset.line = String(index + 1);
      number.setAttribute('aria-hidden', 'true');
      fragment.appendChild(number);
      for (const seg of highlightLine(line)) {
        if (seg.cls === 'txt') {
          fragment.append(seg.text);
          continue;
        }
        const span = document.createElement('span');
        span.className = 'hl-' + seg.cls;
        span.textContent = seg.text;
        fragment.appendChild(span);
      }
    }
    outputEl.replaceChildren(fragment);
  }
  fillGutter(outputGutter, count);
  outputGutter.scrollTop = outputScroll.scrollTop;
  outputLineCounter.textContent = lineCountLabel(count);
  const bytes = new TextEncoder().encode(text).length;
  outputSize.textContent = !bytes ? '' : bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB';
}

function fillGutter(gutter: HTMLDivElement, count: number): void {
  if (gutter.dataset.lines === String(count)) return;
  gutter.dataset.lines = String(count);
  gutter.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
}

outputScroll.addEventListener('scroll', () => { outputGutter.scrollTop = outputScroll.scrollTop; });

/* ----------------------------------------------------------- diagnostics */

let drawerPreference: boolean | undefined;

function expandDiagnostics(expanded: boolean): void {
  diagList.hidden = !expanded;
  diagToggle.setAttribute('aria-expanded', String(expanded));
}

diagToggle.addEventListener('click', () => {
  drawerPreference = diagList.hidden;
  expandDiagnostics(drawerPreference);
});

function renderDiagnostics(diagnostics: Diagnostic[], offset = 0): void {
  if (offset === 0) diagList.replaceChildren();
  if (!diagnostics.length) {
    const li = document.createElement('li');
    li.textContent = '暂无诊断信息';
    diagList.append(li);
    return;
  }
  const fragment = document.createDocumentFragment();
  const end = Math.min(diagnostics.length, offset + 80);
  for (let i = offset; i < end; i++) {
    const d = diagnostics[i]!;
    const li = document.createElement('li');
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'diag-item';
    jump.title = '跳转到源码第 ' + d.line + ' 行';
    const level = document.createElement('span');
    level.className = d.severity;
    level.textContent = diagLabel(d.severity);
    const line = document.createElement('span');
    line.textContent = '第 ' + d.line + ' 行';
    const code = document.createElement('code');
    code.textContent = d.code;
    const msg = document.createElement('span');
    msg.textContent = d.message;
    jump.append(level, line, code, msg);
    jump.addEventListener('click', () => gotoSourceLine(d.line));
    li.appendChild(jump);
    fragment.appendChild(li);
  }
  if (end < diagnostics.length) {
    const li = document.createElement('li');
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = '查看更多（还剩 ' + (diagnostics.length - end) + ' 条）';
    more.addEventListener('click', () => {
      li.remove();
      renderDiagnostics(diagnostics, end);
    });
    li.appendChild(more);
    fragment.appendChild(li);
  }
  diagList.appendChild(fragment);
}

/* -------------------------------------------------------------- compiler */

let revision = 0;
let debounceTimer: number | undefined;
let worker: Worker | undefined;
let busy = false;
let useWorker = typeof Worker !== 'undefined';

function display(outcome?: CompileOutcome, ms?: number): void {
  lastOutcome = outcome;
  compact = undefined;
  updateOutput();
  outputShell.removeAttribute('aria-busy');
  const status = statusOf(sourceEl.value, outcome?.errorCount ?? 0, outcome?.commandCount ?? 0);
  badgePass.textContent = status.label;
  badgePass.className = status.key;
  elapsed.textContent = ms === undefined ? '' : ms.toFixed(1) + ' ms';
  const warnings = outcome?.warningCount ?? 0;
  const errors = outcome?.errorCount ?? 0;
  const labels = badgeLabels(outcome?.commandCount ?? 0, errors, warnings);
  badgeWarnings.textContent = labels.warnings;
  badgeWarnings.classList.toggle('warning', !!warnings);
  badgeErrors.textContent = labels.errors;
  badgeErrors.hidden = !errors;
  // Line zero is the already visible mode selection, not a source location.
  const diagnostics = outcome?.diagnostics.filter(d => d.line > 0) ?? [];
  badgeInfo.textContent = (diagnostics.length - warnings - errors) + ' 条信息';
  renderDiagnostics(diagnostics);
  expandDiagnostics(drawerPreference ?? (warnings > 0 || errors > 0));
  for (const button of outputActions) button.disabled = !outcome?.commandCount;
}

function failed(): void {
  display();
  badgePass.textContent = '编译失败';
  badgePass.className = 'fail';
  outputHint.textContent = '编译失败';
  outputDetail.textContent = '请检查输入，或分段导入文件。';
}

async function dispatch(id: number, job: Job): Promise<void> {
  if (useWorker) {
    try {
      // Superseded work must neither delay new edits nor publish stale output.
      if (busy) {
        worker?.terminate();
        worker = undefined;
      }
      const active = worker ??= new Worker(compilerUrl, { type: 'module' });
      active.onmessage = ({ data }) => {
        if (active !== worker) return;
        busy = false;
        active.onerror = null;
        if (id !== revision) return;
        if (data.error) failed();
        else display({ ...data.outcome, output: data.outcome.raw }, data.elapsed);
      };
      active.onerror = (event) => {
        event.preventDefault();
        if (active !== worker) return;
        active.terminate();
        worker = undefined;
        busy = false;
        useWorker = false;
        if (id === revision) void dispatch(id, job);
      };
      active.postMessage(job);
      busy = true;
      return;
    } catch {
      useWorker = false;
    }
  }
  // Use the same built module without shipping a duplicate compiler bundle.
  try {
    const { compile }: typeof import('./compiler.worker.js') = await import(/* @vite-ignore */ compilerUrl);
    if (id !== revision) return;
    const start = performance.now();
    const outcome = compile(job.source, job.options);
    display(outcome, performance.now() - start);
  } catch {
    if (id === revision) failed();
  }
}

function runCompile(delay = 0): void {
  const id = ++revision;
  window.clearTimeout(debounceTimer);
  const source = sourceEl.value;
  editorShell.classList.toggle('empty', !source);
  clearBtn.disabled = !source;
  lineCounter.textContent = lineCountLabel(source ? gutterCount(source) : 0);
  queueGutter();
  if (!source.trim()) {
    if (busy) {
      worker?.terminate();
      worker = undefined;
      busy = false;
    }
    display();
    return;
  }
  lastOutcome = undefined;
  compact = undefined;
  for (const button of outputActions) button.disabled = true;
  outputShell.setAttribute('aria-busy', 'true');
  badgePass.textContent = '编译中…';
  badgePass.className = 'standby';
  elapsed.textContent = '';
  debounceTimer = window.setTimeout(() => {
    if (id === revision) void dispatch(id, { source, options: { ...state, format: 'A' } });
  }, delay);
}

/* ---------------------------------------------------------------- gutter */

const sourceLineMirror = document.createElement('div');
sourceLineMirror.className = 'source-line-mirror';
sourceLineMirror.setAttribute('aria-hidden', 'true');
editorShell.appendChild(sourceLineMirror);

let wrapPreference: boolean | undefined;
let frame = 0;
let gutterKey = '';
let gutterText = '';

function queueGutter(): void {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    updateGutter();
  });
}

function updateGutter(): void {
  const text = sourceEl.value;
  const count = gutterCount(text);
  const wrap = wrapPreference ?? (count <= 1000 && text.length <= 128_000);
  wrapBtn.setAttribute('aria-pressed', String(wrap));
  outputShell.classList.toggle('wrap', wrap);
  const mode = wrap ? 'soft' : 'off';
  if (sourceEl.wrap !== mode) sourceEl.wrap = mode;
  const key = [sourceEl.clientWidth, wrap, count].join('/');
  if (key === gutterKey && (!wrap || text === gutterText)) return;
  gutterKey = key;
  gutterText = text;
  if (!wrap) {
    fillGutter(gutterEl, count);
  } else {
    // Measure wrapped rows together, with the same width and font as the editor.
    delete gutterEl.dataset.lines;
    sourceLineMirror.style.width = sourceEl.clientWidth + 'px';
    const mirror = document.createDocumentFragment();
    const rows = text.split('\n').map(line => {
      const row = document.createElement('div');
      row.textContent = line || '\u00a0';
      mirror.appendChild(row);
      return row;
    });
    sourceLineMirror.replaceChildren(mirror);
    const heights = rows.map(row => row.offsetHeight);
    sourceLineMirror.replaceChildren();
    const fragment = document.createDocumentFragment();
    heights.forEach((height, i) => {
      const row = document.createElement('div');
      row.textContent = String(i + 1);
      row.style.height = height + 'px';
      fragment.appendChild(row);
    });
    gutterEl.replaceChildren(fragment);
  }
  gutterEl.scrollTop = sourceEl.scrollTop;
}

wrapBtn.addEventListener('click', () => {
  wrapPreference = wrapBtn.getAttribute('aria-pressed') !== 'true';
  updateGutter();
});
sourceEl.addEventListener('scroll', () => { gutterEl.scrollTop = sourceEl.scrollTop; });
new ResizeObserver(queueGutter).observe(sourceEl);
void document.fonts.ready.then(() => { gutterKey = ''; queueGutter(); });

function gotoSourceLine(lineNo: number): void {
  if (!lastOutcome) return;
  const source = sourceEl.value;
  let start = 0;
  for (let i = 1; i < lineNo; i++) start = source.indexOf('\n', start) + 1;
  const end = source.indexOf('\n', start);
  sourceEl.focus();
  sourceEl.setSelectionRange(start, end < 0 ? source.length : end);
  updateGutter();
  const row = gutterEl.children[lineNo - 1];
  const top = row instanceof HTMLElement ? row.offsetTop : (lineNo - 1) * parseFloat(getComputedStyle(sourceEl).lineHeight);
  sourceEl.scrollTop = Math.max(0, top - sourceEl.clientHeight / 3);
  sourceEl.scrollLeft = 0;
  gutterEl.scrollTop = sourceEl.scrollTop;
}

/* ------------------------------------------------------------ input api */

sourceEl.addEventListener('input', () => {
  importVersion++;
  runCompile(DEBOUNCE_MS);
});

function updateFromFile(text: string, name: string): void {
  importedFileName = name;
  sourceEl.value = text;
  runCompile();
  fileLabel.title = fileLabel.textContent = name;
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
  fileLabel.title = '';
  fileLabel.textContent = '未命名';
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

/* ------------------------------------------------------- mode and format */

for (const group of ['mode-toggle', 'format-toggle']) {
  const buttons = el(group).querySelectorAll('button');
  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-pressed') === 'true') return;
      for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
      if (group === 'mode-toggle') {
        state.mode = button.dataset.mode === 'optimized' ? 'optimized' : 'faithful';
        runCompile();
      } else {
        state.format = button.dataset.format === 'B' ? 'B' : 'A';
        if (lastOutcome) updateOutput();
      }
    });
  }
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
  noticeTimer = window.setTimeout(() => { notice.textContent = ''; }, message.length < 25 ? 1700 : 4500);
}

function flash(btn: HTMLButtonElement, text: string, failed = false): void {
  const label = btn.querySelector('span')!;
  const original = btn.dataset.label ?? label.textContent ?? '';
  btn.dataset.label = original;
  label.textContent = text;
  btn.classList.toggle('failed', failed);
  window.clearTimeout(flashTimers.get(btn));
  flashTimers.set(
    btn,
    window.setTimeout(() => {
      label.textContent = original;
      btn.classList.remove('failed');
    }, FLASH_MS),
  );
}

copyBtn.addEventListener('click', async () => {
  const outcome = lastOutcome;
  if (!outcome) return;
  try {
    await navigator.clipboard.writeText(outcome.output);
    flash(copyBtn, '已复制');
    showNotice('结果已复制');
  } catch {
    flash(copyBtn, '复制失败', true);
    showNotice('无法访问剪贴板，可以选中输出并手动复制。');
  }
});

function openParticleViewer(mode: 'editor' | 'preview'): void {
  const outcome = lastOutcome;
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
  const outcome = lastOutcome;
  if (!outcome) return;
  const text = compactOutput(outcome);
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
runCompile();
