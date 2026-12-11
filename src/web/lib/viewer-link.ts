import { deflateSync, strFromU8 } from 'fflate';

const PARTICLE_VIEWER_URL = 'https://nekows.github.io/ParticleViewer/';
const MAX_JSON_BYTES = 16 * 1024 * 1024;
// Chromium blocks navigation above 2 MiB, even when only the fragment is large.
const MAX_NAVIGATION_URL_LENGTH = 2 * 1024 * 1024;

export function buildParticleViewerUrl(source: string, mode: 'editor' | 'preview'): string {
  // ParticleViewer b3945c9 shares versioned UTF-8 JSON as raw DEFLATE in the fragment.
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, c: source }));
  if (bytes.length > MAX_JSON_BYTES) throw new RangeError('Share payload is too large');
  const payload = btoa(strFromU8(deflateSync(bytes, { level: 9 }), true))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

  const url = new URL(PARTICLE_VIEWER_URL);
  if (mode === 'preview') url.search = 'preview=1&timeline=1';
  url.hash = `p=${payload}`;
  const href = url.href;
  if (href.length > MAX_NAVIGATION_URL_LENGTH) throw new RangeError('Share URL is too long');
  return href;
}
