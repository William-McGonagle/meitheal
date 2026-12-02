/**
 * Map protocol design tokens → host (Astryx) values.
 * Never accept raw CSS, hex colors, or pixel strings from the guest.
 */

import type {
  AlignToken,
  BadgeVariant,
  ButtonVariant,
  GapToken,
  JustifyToken,
  MaxWidthToken,
  SizeToken,
  TextVariant,
  ToneToken,
} from '@meitheal/ui-protocol';

/** Astryx spacing steps used by Stack/Grid/Card. */
export type HostSpacing = 0 | 0.5 | 1 | 1.5 | 2 | 3 | 4 | 5 | 6 | 8 | 10;

const GAP_MAP: Record<GapToken, HostSpacing> = {
  none: 0,
  xs: 1,
  sm: 2,
  md: 3,
  lg: 5,
  xl: 8,
};

export function mapGap(token: GapToken | undefined): HostSpacing | undefined {
  if (token === undefined) return undefined;
  return GAP_MAP[token];
}

export function mapGapRequired(token: GapToken | undefined, fallback: HostSpacing): HostSpacing {
  return mapGap(token) ?? fallback;
}

export type HostButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive';

export function mapButtonVariant(token: ButtonVariant | undefined): HostButtonVariant {
  if (token === 'danger') return 'destructive';
  if (token === 'primary' || token === 'secondary' || token === 'ghost') return token;
  return 'secondary';
}

export type HostBadgeVariant = 'neutral' | 'info' | 'success' | 'warning' | 'error';

export function mapBadgeVariant(token: BadgeVariant | undefined): HostBadgeVariant {
  if (token === 'danger') return 'error';
  if (token === 'accent' || token === 'info') return 'info';
  if (token === 'success' || token === 'warning' || token === 'neutral') return token;
  return 'neutral';
}

/** Map protocol Card.tone → Astryx Card.variant. */
export type HostCardVariant =
  'default' | 'muted' | 'blue' | 'cyan' | 'green' | 'orange' | 'red' | 'gray';

export function mapCardTone(tone: ToneToken | undefined): HostCardVariant {
  switch (tone) {
    case 'accent':
      return 'blue';
    case 'info':
      return 'cyan';
    case 'success':
      return 'green';
    case 'warning':
      return 'orange';
    case 'danger':
      return 'red';
    case 'neutral':
      return 'muted';
    case undefined:
      return 'default';
  }
}

export type HostDividerVariant = 'subtle' | 'strong';

export function mapDividerTone(tone: ToneToken | undefined): HostDividerVariant {
  switch (tone) {
    case 'danger':
    case 'warning':
    case 'accent':
    case 'info':
      return 'strong';
    case 'success':
    case 'neutral':
    case undefined:
      return 'subtle';
  }
}

const MAX_WIDTH_CLASS: Record<MaxWidthToken, string> = {
  sm: 'rui-max-sm',
  md: 'rui-max-md',
  lg: 'rui-max-lg',
  xl: 'rui-max-xl',
  full: 'rui-max-full',
};

export function mapMaxWidthClass(token: MaxWidthToken | undefined): string | undefined {
  if (token === undefined) return undefined;
  return MAX_WIDTH_CLASS[token];
}

export type HostBannerStatus = 'info' | 'warning' | 'error' | 'success';

export function mapToneToBannerStatus(tone: ToneToken | undefined): HostBannerStatus {
  switch (tone) {
    case 'danger':
      return 'error';
    case 'warning':
      return 'warning';
    case 'success':
      return 'success';
    case 'accent':
    case 'info':
    case 'neutral':
    case undefined:
      return 'info';
  }
}

export type HostTextType = 'body' | 'supporting' | 'label';
/** Closed subset of Astryx TextColorMap. */
export type HostTextColor = 'primary' | 'secondary' | 'accent';

export function mapTextVariant(variant: TextVariant | undefined): {
  type: HostTextType;
  color?: HostTextColor;
} {
  switch (variant) {
    case 'caption':
      return { type: 'supporting', color: 'secondary' };
    case 'label':
      return { type: 'label' };
    case 'muted':
      return { type: 'body', color: 'secondary' };
    case 'body':
    case undefined:
      return { type: 'body' };
  }
}

export function mapToneToTextColor(tone: ToneToken | undefined): HostTextColor | undefined {
  switch (tone) {
    case 'danger':
    case 'warning':
    case 'neutral':
      return 'secondary';
    case 'success':
    case 'accent':
    case 'info':
      return 'accent';
    case undefined:
      return undefined;
  }
}

export type HostSize = 'sm' | 'md' | 'lg';

export function mapSize(token: SizeToken | undefined): HostSize {
  if (token === 'sm' || token === 'lg') return token;
  return 'md';
}

/** Image display size in CSS pixels derived from size tokens (host-owned). */
export function mapImageSizePx(token: SizeToken | undefined): number {
  switch (token) {
    case 'sm':
      return 64;
    case 'lg':
      return 256;
    case 'md':
    case undefined:
      return 128;
  }
}

export function mapAlign(token: AlignToken | undefined): AlignToken | undefined {
  return token;
}

export function mapJustify(token: JustifyToken | undefined): JustifyToken | undefined {
  return token;
}

/** CSS custom property classes for responsive grids (token → host class only). */
export function gridColumnClass(columns: number): string {
  const n = Math.min(12, Math.max(1, Math.floor(columns)));
  return `rui-grid-cols-${n}`;
}
