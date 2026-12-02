/**
 * Host-owned image resolution. Guests never supply raw URLs or `src` props.
 * Artifact images go through a host resolver; data images become `data:` URLs
 * built here only for allowlisted raster media types within size limits.
 */

import {
  MAX_IMAGE_DATA_BYTES,
  imageDataSourceSchema,
  imageArtifactSourceSchema,
  type ImageMediaType,
} from '@meitheal/ui-protocol';

export type ArtifactImageRef = {
  readonly kind: 'artifact';
  readonly digest: string;
  readonly path: string;
};

export type DataImageRef = {
  readonly kind: 'data';
  readonly mediaType: ImageMediaType;
  readonly base64: string;
};

export type ImageSourceRef = ArtifactImageRef | DataImageRef;

export type ArtifactImageResolver = (ref: ArtifactImageRef) => string | undefined;

export type ResolvedImage =
  { readonly ok: true; readonly src: string } | { readonly ok: false; readonly reason: string };

const ALLOWED_MEDIA: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);

function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** Validate and build a host-owned data URL. Never returns guest-supplied URLs. */
export function buildDataImageUrl(source: unknown): ResolvedImage {
  const parsed = imageDataSourceSchema.safeParse(source);
  if (!parsed.success) {
    return { ok: false, reason: 'Invalid data image source' };
  }
  const { mediaType, base64 } = parsed.data;
  if (!ALLOWED_MEDIA.has(mediaType)) {
    return { ok: false, reason: `Media type not allowlisted: ${mediaType}` };
  }
  if (mediaType === ('image/svg+xml' as string)) {
    return { ok: false, reason: 'SVG images are not allowed' };
  }
  const bytes = decodedBase64Bytes(base64);
  if (bytes <= 0 || bytes > MAX_IMAGE_DATA_BYTES) {
    return { ok: false, reason: `Image data size ${bytes} exceeds limit` };
  }
  // Host constructs the data URL — guest never supplies a ready-made data: URL.
  return { ok: true, src: `data:${mediaType};base64,${base64}` };
}

export function resolveArtifactImage(
  source: unknown,
  resolver: ArtifactImageResolver | undefined,
): ResolvedImage {
  const parsed = imageArtifactSourceSchema.safeParse(source);
  if (!parsed.success) {
    return { ok: false, reason: 'Invalid artifact image source' };
  }
  if (resolver === undefined) {
    return { ok: false, reason: 'No artifact image resolver configured' };
  }
  const src = resolver({
    kind: 'artifact',
    digest: parsed.data.digest,
    path: parsed.data.path,
  });
  if (typeof src !== 'string' || src.length === 0) {
    return { ok: false, reason: 'Artifact image could not be resolved' };
  }
  // Reject schemes the host resolver must not return for live rendering.
  const lower = src.trim().toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    return { ok: false, reason: 'Resolved artifact URL uses a forbidden scheme' };
  }
  return { ok: true, src };
}

export function resolveImageSource(
  source: unknown,
  resolver: ArtifactImageResolver | undefined,
): ResolvedImage {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { ok: false, reason: 'Image source must be an object' };
  }
  const kind = (source as { kind?: unknown }).kind;
  if (kind === 'data') return buildDataImageUrl(source);
  if (kind === 'artifact') return resolveArtifactImage(source, resolver);
  return { ok: false, reason: 'Image source kind must be artifact or data' };
}
