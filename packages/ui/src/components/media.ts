import type { ImageMediaType, SizeToken, UiNode } from '@meitheal/ui-protocol';
import { authoringError } from '../errors.js';
import { assertAuthoringKeys, assertSafeText, buildComponent, pickDefined } from './shared.js';

export interface ImageArtifactSource {
  readonly kind: 'artifact';
  /** Content digest `sha256:<64 hex>` of the pinned artifact. */
  readonly digest: string;
  readonly path: string;
}

export interface ImageDataSource {
  readonly kind: 'data';
  readonly mediaType: ImageMediaType;
  readonly base64: string;
}

export type ImageSource = ImageArtifactSource | ImageDataSource;

export interface ImageProps {
  readonly id?: string;
  readonly source: ImageSource;
  readonly alt: string;
  readonly width?: SizeToken;
  readonly height?: SizeToken;
}

/**
 * Allowlisted image only: pinned artifact digest+path, or small base64 raster.
 * Never arbitrary URLs, SVG, or remote hosts.
 */
export function Image(props: ImageProps): UiNode {
  assertAuthoringKeys(props, ['source', 'alt', 'width', 'height'], 'Image');
  const source = props.source;
  if (source.kind === 'artifact') {
    if (!source.path || source.path.includes('..') || source.path.startsWith('/')) {
      throw authoringError('Image artifact path must be relative and non-traversing');
    }
  } else if (source.kind === 'data') {
    if (
      source.mediaType !== 'image/png' &&
      source.mediaType !== 'image/jpeg' &&
      source.mediaType !== 'image/webp'
    ) {
      throw authoringError('Image data mediaType must be png, jpeg, or webp');
    }
  } else {
    throw authoringError('Image source kind must be artifact or data');
  }

  return buildComponent(
    'Image',
    pickDefined({
      source,
      alt: assertSafeText(props.alt, 'alt'),
      width: props.width,
      height: props.height,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}
