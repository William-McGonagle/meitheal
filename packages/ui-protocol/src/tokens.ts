import { z } from 'zod';

/**
 * Semantic design tokens only — no raw CSS values, hex colors, or pixel numbers.
 * The trusted renderer maps these to host theme styles.
 */

export const gapTokenSchema = z.enum(['none', 'xs', 'sm', 'md', 'lg', 'xl']);
export type GapToken = z.infer<typeof gapTokenSchema>;

export const sizeTokenSchema = z.enum(['sm', 'md', 'lg']);
export type SizeToken = z.infer<typeof sizeTokenSchema>;

export const toneTokenSchema = z.enum([
  'neutral',
  'accent',
  'success',
  'warning',
  'danger',
  'info',
]);
export type ToneToken = z.infer<typeof toneTokenSchema>;

export const alignTokenSchema = z.enum(['start', 'center', 'end', 'stretch']);
export type AlignToken = z.infer<typeof alignTokenSchema>;

export const justifyTokenSchema = z.enum(['start', 'center', 'end', 'between']);
export type JustifyToken = z.infer<typeof justifyTokenSchema>;

export const textVariantSchema = z.enum(['body', 'caption', 'label', 'muted']);
export type TextVariant = z.infer<typeof textVariantSchema>;

export const headingLevelSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);
export type HeadingLevel = z.infer<typeof headingLevelSchema>;

export const buttonVariantSchema = z.enum(['primary', 'secondary', 'ghost', 'danger']);
export type ButtonVariant = z.infer<typeof buttonVariantSchema>;

export const badgeVariantSchema = z.enum([
  'neutral',
  'accent',
  'success',
  'warning',
  'danger',
  'info',
]);
export type BadgeVariant = z.infer<typeof badgeVariantSchema>;

/** Content column width tokens — host maps to CSS max-width. */
export const maxWidthTokenSchema = z.enum(['sm', 'md', 'lg', 'xl', 'full']);
export type MaxWidthToken = z.infer<typeof maxWidthTokenSchema>;

/** Table density — host maps to Astryx Table density. */
export const tableDensitySchema = z.enum(['compact', 'normal']);
export type TableDensity = z.infer<typeof tableDensitySchema>;

/** Discrete column-count tokens (1–12). Not raw CSS. */
export const columnCountTokenSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
  z.literal(9),
  z.literal(10),
  z.literal(11),
  z.literal(12),
]);
export type ColumnCountToken = z.infer<typeof columnCountTokenSchema>;

/** Responsive column token set; at least one breakpoint must be set. */
export const responsiveColumnsSchema = z
  .object({
    base: columnCountTokenSchema.optional(),
    sm: columnCountTokenSchema.optional(),
    md: columnCountTokenSchema.optional(),
    lg: columnCountTokenSchema.optional(),
  })
  .strict()
  .refine(
    (v) => v.base !== undefined || v.sm !== undefined || v.md !== undefined || v.lg !== undefined,
    'at least one column breakpoint required',
  );
export type ResponsiveColumns = z.infer<typeof responsiveColumnsSchema>;

export const gridColumnsSchema = z.union([columnCountTokenSchema, responsiveColumnsSchema]);
export type GridColumns = z.infer<typeof gridColumnsSchema>;

/**
 * Closed semantic role enum for layout containers.
 * Host maps these to platform a11y roles; no arbitrary ARIA role strings.
 */
export const semanticRoleSchema = z.enum([
  'region',
  'group',
  'list',
  'listitem',
  'status',
  'alert',
  'navigation',
  'main',
  'complementary',
]);
export type SemanticRole = z.infer<typeof semanticRoleSchema>;

/** Allowlisted raster media types for Image data sources. No SVG. */
export const imageMediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export type ImageMediaType = z.infer<typeof imageMediaTypeSchema>;
