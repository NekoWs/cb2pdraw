/**
 * Web workbench pure-logic tests (DOM-free): Mode B flattening, comment
 * stripping, preset zero-error compilation, highlighter losslessness, and the
 * zh-CN UI-shell helpers (seed parsing, status/badge labels, gutter counting).
 * The src/web/lib modules are importable here because they never touch
 * document/window; the DOM wiring itself lives in src/web/main.ts.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { PRESETS } from '../src/web/lib/presets.js';
import { isCommentLine, stripCommentLines, toSingleLine } from '../src/web/lib/format.js';
import { highlightLine } from '../src/web/lib/highlight.js';
import { compile, DEFAULT_SEED } from '../src/web/lib/compile.js';
import { buildParticleViewerUrl } from '../src/web/lib/viewer-link.js';
import {
  badgeLabels,
  commandCountLabel,
  diagLabel,
  gutterCount,
  lineCountLabel,
  parseSeed,
  statusOf,
} from '../src/web/lib/shell.js';

const opts = { mode: 'faithful' as const, seed: DEFAULT_SEED, format: 'A' as const };

describe('ParticleViewer link size', () => {
  it('rejects a URL that would be blocked by browser navigation despite fitting the payload format', () => {
    const text = createHash('shake256', { outputLength: 2 * 1024 * 1024 })
      .update('cb2pdraw share fixture').digest('base64');
    expect(() => buildParticleViewerUrl(`# ${text}`, 'preview')).toThrow('Share URL is too long');
  });
});

describe('format: Mode B single-line flattening', () => {
  it('strips an optional slash from Java function commands', () => {
    expect(toSingleLine(' /pdraw camera reset\r\n/execute run pdraw camera reset\r\n'))
      .toBe('pdraw camera reset\nexecute run pdraw camera reset');
  });
  it('joins trailing-backslash continuations into one physical line', () => {
    const multi = [
      'pdraw particle emitter a at 0 0 0 { \\',
      '  spawn particle:minecraft:flame; \\',
      '}',
    ].join('\n');
    const flat = toSingleLine(multi);
    expect(flat).toBe('pdraw particle emitter a at 0 0 0 { spawn particle:minecraft:flame; }');
    expect(flat.split('\n')).toHaveLength(1);
  });

  it('strips # comments and blank lines between commands', () => {
    const text = '# header\n\npdraw particle a\n\n# [cb2pdraw:W-X] note\n\npdraw particle b\n';
    expect(toSingleLine(text)).toBe('pdraw particle a\npdraw particle b');
  });

  it('stripCommentLines removes comment and blank lines only', () => {
    expect(stripCommentLines('# a\n\nx\n# b\n').split('\n')).toEqual(['x']);
    expect(stripCommentLines('')).toBe('');
  });

  it('isCommentLine recognises leading-# lines only', () => {
    expect(isCommentLine('# x')).toBe(true);
    expect(isCommentLine('   # x')).toBe(true);
    expect(isCommentLine('pdraw # not first')).toBe(false);
    expect(isCommentLine('pdraw particle a')).toBe(false);
  });

  it('Mode B output for every preset: no comments, no continuations, one line per command', () => {
    for (const preset of PRESETS) {
      const outcome = compile(preset.source, { ...opts, format: 'B' });
      const lines = outcome.output.split('\n');
      for (const line of lines) {
        expect(isCommentLine(line)).toBe(false);
        expect(line.trimEnd().endsWith('\\')).toBe(false);
      }
      expect(lines).toHaveLength(outcome.commandCount);
    }
  });
});

describe('presets transpile without errors', () => {
  it.each(PRESETS.map((preset) => [preset.id, preset.source] as const))(
    '%s → 0 errors, ≥1 command, non-empty Mode A output',
    (_id, source) => {
      const outcome = compile(source, opts);
      expect(outcome.errorCount).toBe(0);
      expect(outcome.commandCount).toBeGreaterThanOrEqual(1);
      expect(outcome.output.trim()).not.toBe('');
      // Mode A keeps the `#` provenance header (ParticleViewer-readable).
      expect(outcome.raw.startsWith('#')).toBe(true);
    },
  );

  it('provides at least four presets covering curve / velocity / color / mixed', () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(4);
    const ids = PRESETS.map((preset) => preset.id);
    for (const required of ['curve', 'velocity', 'color-alpha', 'mixed']) {
      expect(ids).toContain(required);
    }
  });

  it('Mode A mixed preset uses continuations, comments and dotted namespaces', () => {
    const mixed = PRESETS.find((preset) => preset.id === 'mixed');
    expect(mixed).toBeDefined();
    const outcome = compile(mixed?.source ?? '', opts);
    expect(outcome.output).toContain('\\');
    expect(outcome.output).toContain('#');
    expect(outcome.output).toContain('pdraw particle compose');
    // Form A `where` predicates reference the sample.* runtime namespace.
    expect(outcome.output).toContain('sample.pos.x');
  });
});

describe('highlighter', () => {
  it('is lossless on every preset output line (both formats)', () => {
    for (const preset of PRESETS) {
      for (const format of ['A', 'B'] as const) {
        const outcome = compile(preset.source, { ...opts, format });
        for (const line of outcome.output.split('\n')) {
          expect(highlightLine(line).map((seg) => seg.text).join('')).toBe(line);
        }
      }
    }
  });

  it('classifies keywords, dotted namespaces, numbers and comments', () => {
    const line = 'pdraw particle emitter e at 0 0 0 sample.pos.x where sample.dis < 2 # note';
    const segs = highlightLine(line);
    expect(segs[0]).toEqual({ text: 'pdraw', cls: 'kw' });
    expect(segs.some((seg) => seg.cls === 'kw' && seg.text === 'where')).toBe(true);
    expect(segs.some((seg) => seg.cls === 'ns' && seg.text === 'sample.pos.x')).toBe(true);
    expect(segs.some((seg) => seg.cls === 'ns' && seg.text === 'sample.dis')).toBe(true);
    expect(segs.some((seg) => seg.cls === 'num' && seg.text === '0')).toBe(true);
    expect(segs.some((seg) => seg.cls === 'num' && seg.text === '2')).toBe(true);
    expect(segs.at(-1)?.cls).toBe('comment');
  });

  it('marks whole-line comments as a single comment segment', () => {
    expect(highlightLine('# pure comment')).toEqual([{ text: '# pure comment', cls: 'comment' }]);
  });

  it('does not treat #rrggbb color literals as comments', () => {
    const line = 'look texture flame color #ff0000 glow false';
    const segs = highlightLine(line);
    expect(segs.some((seg) => seg.cls === 'comment')).toBe(false);
    expect(segs.map((seg) => seg.text).join('')).toBe(line);
  });
});

describe('shell helpers (zh-CN UI)', () => {
  it('parseSeed accepts trimmed integer literals only', () => {
    expect(parseSeed('20240613')).toBe(20240613);
    expect(parseSeed(' 42 ')).toBe(42);
    expect(parseSeed('-7')).toBe(-7);
    expect(parseSeed('0')).toBe(0);
    expect(parseSeed('99999999999999')).toBe(99999999999999);
    expect(parseSeed(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('parseSeed rejects non-integer / empty / oversized input', () => {
    expect(parseSeed('')).toBeUndefined();
    expect(parseSeed('   ')).toBeUndefined();
    expect(parseSeed('abc')).toBeUndefined();
    expect(parseSeed('1.5')).toBeUndefined();
    expect(parseSeed('1e5')).toBeUndefined();
    expect(parseSeed('--7')).toBeUndefined();
    expect(parseSeed('99999999999999999999')).toBeUndefined();
  });

  it('statusOf maps empty input to 待机', () => {
    expect(statusOf('', 0, 0)).toEqual({ key: 'standby', label: '待机' });
    expect(statusOf('   \n  ', 0, 0)).toEqual({ key: 'standby', label: '待机' });
  });

  it('statusOf reports exact counts for pass / fail', () => {
    expect(statusOf('# comment only', 0, 0)).toEqual({ key: 'standby', label: '未生成命令' });
    expect(statusOf('/particle x', 0, 3)).toEqual({
      key: 'pass',
      label: '编译成功 · 3 条命令',
    });
    expect(statusOf('/particle x', 2, 1)).toEqual({
      key: 'fail',
      label: '编译失败 · 2 个错误',
    });
  });

  it('badgeLabels produce exact zh-CN counts', () => {
    expect(badgeLabels(12, 0, 3)).toEqual({ commands: '12 条命令', errors: '0 个错误', warnings: '3 个警告' });
    expect(badgeLabels(0, 5, 0)).toEqual({ commands: '0 条命令', errors: '5 个错误', warnings: '0 个警告' });
  });

  it('lineCountLabel / commandCountLabel carry the exact suffixes', () => {
    expect(lineCountLabel(0)).toBe('0 行');
    expect(lineCountLabel(42)).toBe('42 行');
    expect(commandCountLabel(7)).toBe('7 条命令');
  });

  it('gutterCount keeps an empty buffer at one row and counts trailing newlines', () => {
    expect(gutterCount('')).toBe(1);
    expect(gutterCount('a')).toBe(1);
    expect(gutterCount('a\nb')).toBe(2);
    expect(gutterCount('a\nb\n')).toBe(3);
    expect(gutterCount('\n')).toBe(2);
  });

  it('diagLabel maps severities to zh-CN level names', () => {
    expect(diagLabel('warning')).toBe('警告');
    expect(diagLabel('info')).toBe('信息');
    expect(diagLabel('error')).toBe('错误');
  });
});
