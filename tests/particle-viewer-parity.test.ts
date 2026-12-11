import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

import { compile, DEFAULT_SEED } from '../src/web/lib/compile.js';
import { PRESETS } from '../src/web/lib/presets.js';
import { buildParticleViewerUrl } from '../src/web/lib/viewer-link.js';

const checkout = process.env.PARTICLE_VIEWER_CHECKOUT;
const viewerRoot = checkout ? resolve(checkout) : fileURLToPath(new URL('../../ParticleViewer/', import.meta.url));
const test = it.skipIf(!checkout && !existsSync(viewerRoot));

test.each([
  { mode: 'faithful', format: 'A' },
  { mode: 'optimized', format: 'B' },
] as const)('shares all presets in $mode/$format through ParticleViewer (PARTICLE_VIEWER_CHECKOUT)', async ({ mode, format }) => {
  const { previewLocation, editorLink } = await import(
    /* @vite-ignore */ pathToFileURL(resolve(viewerRoot, 'src/ui/preview-location.ts')).href
  );
  const { decodeBase64Url, decodeSharePayload } = await import(
    /* @vite-ignore */ pathToFileURL(resolve(viewerRoot, 'src/ui/share-payload.ts')).href
  );
  const { parseCommand } = await import(
    /* @vite-ignore */ pathToFileURL(resolve(viewerRoot, 'src/command/parse.ts')).href
  );

  const allPresets = PRESETS.map(({ source }) => source).join('\n');
  const input = Array.from({ length: 40 }, (_, index) => allPresets.replace(
    /\b(flame|blaze) 0 ([05]) 0\b/g,
    `$1 ${index} $2 0`,
  )).join('\n');
  const result = compile(input, { mode, seed: DEFAULT_SEED, format });
  expect(result.errorCount).toBe(0);
  expect(result.commandCount).toBeGreaterThanOrEqual(300);
  if (format === 'A') {
    expect(result.output).toContain('注释行原样直通');
    expect(result.output).toContain('\\\n');
  }
  const source = format === 'A' ? result.output.replaceAll('\n', '\r\n') : result.output;
  const sourceBytes = Buffer.from(source, 'utf8');
  expect(sourceBytes.byteLength).toBeGreaterThan(64 * 1024);

  const editor = new URL(buildParticleViewerUrl(source, 'editor'));
  const preview = new URL(buildParticleViewerUrl(source, 'preview'));
  const base = 'https://nekows.github.io/ParticleViewer/';
  expect(editor.origin + editor.pathname + editor.search).toBe(base);
  expect(preview.origin + preview.pathname + preview.search).toBe(`${base}?preview=1&timeline=1`);
  expect(editor.hash).toMatch(/^#p=[A-Za-z0-9_-]+$/);
  expect(preview.hash).toBe(editor.hash);

  const bytes = decodeBase64Url(editor.hash.slice(3));
  expect(bytes).toBeInstanceOf(Uint8Array);
  if (!bytes) throw new Error('Invalid ParticleViewer base64url fragment');
  const shared = decodeSharePayload(bytes);
  if (!shared) throw new Error('Invalid ParticleViewer share payload');
  expect(Buffer.from(shared?.source ?? '', 'utf8').equals(sourceBytes)).toBe(true);

  const reopened = new URL(editorLink(preview.href));
  expect(reopened.href).toBe(editor.href);
  for (const [url, only] of [[editor, false], [preview, true], [reopened, false]] as const) {
    const location = previewLocation(url.search, url.hash);
    expect(location).toMatchObject({ only, timeline: true, autoplay: only });
    expect(Buffer.from(location.command ?? '', 'utf8').equals(sourceBytes)).toBe(true);
  }

  const parsed = parseCommand(shared.source);
  expect(parsed.issue).toBeUndefined();
  expect(parsed.warnings).toEqual([]);
  expect(parsed.command?.kind).toBe('sequence');
  expect(parsed.command?.commands).toHaveLength(result.commandCount);
});
