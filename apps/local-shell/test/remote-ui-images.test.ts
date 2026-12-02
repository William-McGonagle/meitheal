import { describe, expect, it } from 'vitest';
import { buildDataImageUrl, resolveImageSource } from '../src/remote-ui/images';

const tinyPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('image source rules', () => {
  it('builds host-owned data URLs for png/jpeg/webp only', () => {
    const ok = buildDataImageUrl({
      kind: 'data',
      mediaType: 'image/png',
      base64: tinyPngBase64,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.src.startsWith('data:image/png;base64,')).toBe(true);
      expect(ok.src.includes(tinyPngBase64)).toBe(true);
    }
  });

  it('accepts jpeg and webp media types', () => {
    for (const mediaType of ['image/jpeg', 'image/webp'] as const) {
      const r = buildDataImageUrl({ kind: 'data', mediaType, base64: tinyPngBase64 });
      expect(r.ok, mediaType).toBe(true);
    }
  });

  it('rejects invalid data sources', () => {
    expect(buildDataImageUrl({ kind: 'data', mediaType: 'image/png', base64: '!!!' }).ok).toBe(
      false,
    );
    expect(buildDataImageUrl({ kind: 'url', url: 'https://evil' }).ok).toBe(false);
    expect(buildDataImageUrl(null).ok).toBe(false);
  });

  it('rejects oversized payloads', () => {
    const huge = 'A'.repeat(100_000);
    const r = buildDataImageUrl({ kind: 'data', mediaType: 'image/png', base64: huge });
    expect(r.ok).toBe(false);
  });

  it('resolves artifacts only through the host resolver', () => {
    const digest = `sha256:${'ab'.repeat(32)}`;
    const missing = resolveImageSource(
      { kind: 'artifact', digest, path: 'icons/a.png' },
      undefined,
    );
    expect(missing.ok).toBe(false);

    const ok = resolveImageSource(
      { kind: 'artifact', digest, path: 'icons/a.png' },
      (ref) => `/artifact/${ref.digest}/${ref.path}`,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.src).toContain('/artifact/');
  });

  it('rejects forbidden schemes from artifact resolver', () => {
    const digest = `sha256:${'cd'.repeat(32)}`;
    const r = resolveImageSource(
      { kind: 'artifact', digest, path: 'x.png' },
      () => 'javascript:alert(1)',
    );
    expect(r.ok).toBe(false);
  });

  it('rejects unknown source kinds and URL-shaped guests', () => {
    expect(resolveImageSource({ kind: 'http', url: 'https://x' }, undefined).ok).toBe(false);
    expect(resolveImageSource('https://x', undefined).ok).toBe(false);
  });
});
