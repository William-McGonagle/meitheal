import { z } from 'zod';
import { actionRefSchema } from './action-ref.js';
import {
  MAX_IMAGE_BASE64_LENGTH,
  MAX_IMAGE_PATH_LENGTH,
  MAX_LIST_ITEMS,
  MAX_NODE_ID_LENGTH,
  MAX_SELECT_OPTIONS,
  MAX_STRING_LENGTH,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TAB_ITEMS,
} from './limits.js';
import {
  alignTokenSchema,
  badgeVariantSchema,
  buttonVariantSchema,
  gapTokenSchema,
  gridColumnsSchema,
  headingLevelSchema,
  imageMediaTypeSchema,
  justifyTokenSchema,
  maxWidthTokenSchema,
  semanticRoleSchema,
  sizeTokenSchema,
  tableDensitySchema,
  textVariantSchema,
  toneTokenSchema,
} from './tokens.js';

/** Closed set of component types. Unknown types are rejected by the validator. */
export const COMPONENT_TYPES = [
  'Box',
  'Stack',
  'HStack',
  'VStack',
  'Grid',
  'Divider',
  'Card',
  'Text',
  'Heading',
  'Code',
  'Label',
  'Field',
  'TextInput',
  'NumberInput',
  'TextArea',
  'Select',
  'Checkbox',
  'Switch',
  'DateInput',
  'Button',
  'Form',
  'Table',
  'List',
  'Badge',
  'Banner',
  'Alert',
  'EmptyState',
  'Spinner',
  'Tabs',
  'Dialog',
  'Image',
  'Link',
] as const;

export type ComponentType = (typeof COMPONENT_TYPES)[number];

export const componentTypeSchema = z.enum(COMPONENT_TYPES);

const plainText = z.string().min(1).max(MAX_STRING_LENGTH);
const optionalPlainText = z.string().max(MAX_STRING_LENGTH);
const fieldName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, 'invalid field name');

/** Node-id reference (mirrors tree.nodeIdSchema; kept local to avoid cycles). */
const nodeIdRefSchema = z
  .string()
  .min(1)
  .max(MAX_NODE_ID_LENGTH)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, 'invalid node id');

/** Shared layout a11y props (closed role enum + bounded text / node-id refs). */
const layoutA11yProps = {
  role: semanticRoleSchema.optional(),
  ariaLabel: plainText.optional(),
  ariaDescribedBy: nodeIdRefSchema.optional(),
} as const;

/** Layout ------------------------------------------------------------------ */

export const boxPropsSchema = z
  .object({
    padding: gapTokenSchema.optional(),
    gap: gapTokenSchema.optional(),
    maxWidth: maxWidthTokenSchema.optional(),
    ...layoutA11yProps,
  })
  .strict();

export const stackPropsSchema = z
  .object({
    gap: gapTokenSchema.optional(),
    align: alignTokenSchema.optional(),
    justify: justifyTokenSchema.optional(),
    maxWidth: maxWidthTokenSchema.optional(),
    ...layoutA11yProps,
  })
  .strict();

export const hStackPropsSchema = stackPropsSchema;
export const vStackPropsSchema = stackPropsSchema;

export const gridPropsSchema = z
  .object({
    columns: gridColumnsSchema,
    gap: gapTokenSchema.optional(),
    maxWidth: maxWidthTokenSchema.optional(),
    ...layoutA11yProps,
  })
  .strict();

export const dividerPropsSchema = z
  .object({
    tone: toneTokenSchema.optional(),
  })
  .strict();

export const cardPropsSchema = z
  .object({
    padding: gapTokenSchema.optional(),
    tone: toneTokenSchema.optional(),
    maxWidth: maxWidthTokenSchema.optional(),
    ...layoutA11yProps,
  })
  .strict();

/** Text -------------------------------------------------------------------- */

export const textPropsSchema = z
  .object({
    content: plainText,
    variant: textVariantSchema.optional(),
    tone: toneTokenSchema.optional(),
  })
  .strict();

export const headingPropsSchema = z
  .object({
    content: plainText,
    level: headingLevelSchema.optional(),
  })
  .strict();

export const codePropsSchema = z
  .object({
    content: plainText,
  })
  .strict();

export const labelPropsSchema = z
  .object({
    content: plainText,
    tone: toneTokenSchema.optional(),
  })
  .strict();

/** Form primitives --------------------------------------------------------- */

export const fieldPropsSchema = z
  .object({
    label: plainText,
    description: optionalPlainText.optional(),
    error: optionalPlainText.optional(),
  })
  .strict();

/** Inputs ------------------------------------------------------------------ */

export const textInputPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    placeholder: optionalPlainText.optional(),
    value: optionalPlainText.optional(),
    disabled: z.boolean().optional(),
    required: z.boolean().optional(),
  })
  .strict();

export const numberInputPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    value: z.number().finite().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    disabled: z.boolean().optional(),
    required: z.boolean().optional(),
  })
  .strict();

export const textAreaPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    placeholder: optionalPlainText.optional(),
    value: optionalPlainText.optional(),
    rows: z.number().int().min(2).max(32).optional(),
    disabled: z.boolean().optional(),
    required: z.boolean().optional(),
  })
  .strict();

export const selectOptionSchema = z
  .object({
    value: z.string().min(1).max(256),
    label: plainText,
  })
  .strict();

export const selectPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    options: z.array(selectOptionSchema).min(1).max(MAX_SELECT_OPTIONS),
    value: z.string().max(256).optional(),
    disabled: z.boolean().optional(),
    required: z.boolean().optional(),
  })
  .strict();

export const checkboxPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    checked: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();

export const switchPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    checked: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();

export const dateInputPropsSchema = z
  .object({
    name: fieldName,
    label: plainText,
    description: optionalPlainText.optional(),
    /** ISO date YYYY-MM-DD only. */
    value: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
      .optional(),
    disabled: z.boolean().optional(),
    required: z.boolean().optional(),
  })
  .strict();

/** Interactive / structure ------------------------------------------------- */

export const buttonPropsSchema = z
  .object({
    label: plainText,
    variant: buttonVariantSchema.optional(),
    size: sizeTokenSchema.optional(),
    disabled: z.boolean().optional(),
    onClick: actionRefSchema.optional(),
  })
  .strict();

export const formPropsSchema = z
  .object({
    onSubmit: actionRefSchema.optional(),
  })
  .strict();

export const tableColumnSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
    header: plainText,
  })
  .strict();

/** Scalar cells (1.0/1.1) plus rich cell kinds (1.2). */
export const tableCellSchema = z.union([
  z.string().max(MAX_STRING_LENGTH),
  z.number(),
  z.boolean(),
  z.null(),
  z
    .object({
      kind: z.literal('text'),
      value: z.string().max(MAX_STRING_LENGTH),
    })
    .strict(),
  z
    .object({
      kind: z.literal('badge'),
      label: plainText,
      variant: badgeVariantSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('link'),
      href: plainText,
      label: plainText,
    })
    .strict(),
]);

export const tableRowSchema = z.record(z.string(), tableCellSchema);

export const tablePropsSchema = z
  .object({
    caption: plainText,
    columns: z.array(tableColumnSchema).min(1).max(MAX_TABLE_COLUMNS),
    rows: z.array(tableRowSchema).max(MAX_TABLE_ROWS),
    /**
     * Optional column key used as stable row identity.
     * When set, each row's value at this column must be a unique non-empty string.
     * Alternatively, rows may carry an explicit `key` field (unique per table).
     */
    rowKey: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
      .optional(),
    density: tableDensitySchema.optional(),
  })
  .strict();

export const listPropsSchema = z
  .object({
    gap: gapTokenSchema.optional(),
    ...layoutA11yProps,
  })
  .strict();

export const badgePropsSchema = z
  .object({
    label: plainText,
    variant: badgeVariantSchema.optional(),
  })
  .strict();

export const bannerPropsSchema = z
  .object({
    title: plainText,
    description: optionalPlainText.optional(),
    tone: toneTokenSchema.optional(),
  })
  .strict();

export const alertPropsSchema = bannerPropsSchema;

/** Optional primary/secondary actions under an empty state (protocol 1.2). */
export const emptyStateActionSchema = z
  .object({
    label: plainText,
    onClick: actionRefSchema,
    variant: buttonVariantSchema.optional(),
  })
  .strict();

export const emptyStatePropsSchema = z
  .object({
    title: plainText,
    description: optionalPlainText.optional(),
    actions: z.array(emptyStateActionSchema).max(4).optional(),
  })
  .strict();

export const spinnerPropsSchema = z
  .object({
    label: plainText,
    size: sizeTokenSchema.optional(),
  })
  .strict();

export const tabItemSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
    label: plainText,
  })
  .strict();

export const tabsPropsSchema = z
  .object({
    items: z.array(tabItemSchema).min(1).max(MAX_TAB_ITEMS),
    activeId: z.string().min(1).max(64).optional(),
    onChange: actionRefSchema.optional(),
  })
  .strict();

/**
 * Modal dialog. `open` is host-owned and driven by app state on the wire.
 * Focus trap, initial focus, and focus-return are host responsibilities — never
 * expressed as guest DOM APIs. `onClose` is an action ref the host invokes
 * (e.g. Escape / dismiss). Nested dialogs are depth-bounded by the validator.
 */
export const dialogPropsSchema = z
  .object({
    title: plainText,
    open: z.boolean(),
    onClose: actionRefSchema.optional(),
  })
  .strict();

const digestStringSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<hex>');

const artifactPathSchema = z
  .string()
  .min(1)
  .max(MAX_IMAGE_PATH_LENGTH)
  .refine(
    (p) =>
      !p.includes('..') &&
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(p) &&
      !p.includes('\0'),
    'artifact path must be relative, non-traversing, and scheme-free',
  );

export const imageArtifactSourceSchema = z
  .object({
    kind: z.literal('artifact'),
    digest: digestStringSchema,
    path: artifactPathSchema,
  })
  .strict();

export const imageDataSourceSchema = z
  .object({
    kind: z.literal('data'),
    mediaType: imageMediaTypeSchema,
    base64: z
      .string()
      .min(1)
      .max(MAX_IMAGE_BASE64_LENGTH)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be standard base64'),
  })
  .strict();

export const imageSourceSchema = z.discriminatedUnion('kind', [
  imageArtifactSourceSchema,
  imageDataSourceSchema,
]);

/**
 * Image with allowlisted sources only — never arbitrary URLs, SVG, or remote hosts.
 * Artifact sources are resolved by the host from the pinned artifact digest+path.
 */
export const imagePropsSchema = z
  .object({
    source: imageSourceSchema,
    alt: plainText,
    width: sizeTokenSchema.optional(),
    height: sizeTokenSchema.optional(),
  })
  .strict();

/**
 * Link targets are internal routes by default (`/path`).
 * External `https:` URLs are only accepted when the host sets `allowExternalHttpsLinks`.
 * No javascript:/data:/protocol-relative URLs ever.
 */
export const linkPropsSchema = z
  .object({
    href: z.string().min(1).max(2048),
    label: plainText,
    external: z.boolean().optional(),
  })
  .strict();

/** Map of component type → strict props schema. */
export const COMPONENT_PROPS_SCHEMAS = {
  Box: boxPropsSchema,
  Stack: stackPropsSchema,
  HStack: hStackPropsSchema,
  VStack: vStackPropsSchema,
  Grid: gridPropsSchema,
  Divider: dividerPropsSchema,
  Card: cardPropsSchema,
  Text: textPropsSchema,
  Heading: headingPropsSchema,
  Code: codePropsSchema,
  Label: labelPropsSchema,
  Field: fieldPropsSchema,
  TextInput: textInputPropsSchema,
  NumberInput: numberInputPropsSchema,
  TextArea: textAreaPropsSchema,
  Select: selectPropsSchema,
  Checkbox: checkboxPropsSchema,
  Switch: switchPropsSchema,
  DateInput: dateInputPropsSchema,
  Button: buttonPropsSchema,
  Form: formPropsSchema,
  Table: tablePropsSchema,
  List: listPropsSchema,
  Badge: badgePropsSchema,
  Banner: bannerPropsSchema,
  Alert: alertPropsSchema,
  EmptyState: emptyStatePropsSchema,
  Spinner: spinnerPropsSchema,
  Tabs: tabsPropsSchema,
  Dialog: dialogPropsSchema,
  Image: imagePropsSchema,
  Link: linkPropsSchema,
} as const;

export type ComponentPropsSchemas = typeof COMPONENT_PROPS_SCHEMAS;

/** Components that must appear inside a Form ancestor. */
export const FORM_CONTROL_TYPES: ReadonlySet<ComponentType> = new Set([
  'TextInput',
  'NumberInput',
  'TextArea',
  'Select',
  'Checkbox',
  'Switch',
  'DateInput',
]);

/** Leaf components that must not have children. */
export const LEAF_TYPES: ReadonlySet<ComponentType> = new Set([
  'Divider',
  'Text',
  'Heading',
  'Code',
  'Label',
  'TextInput',
  'NumberInput',
  'TextArea',
  'Select',
  'Checkbox',
  'Switch',
  'DateInput',
  'Button',
  'Table',
  'Badge',
  'Banner',
  'Alert',
  'EmptyState',
  'Spinner',
  'Image',
  'Link',
]);

/** Layout containers that accept semantic role / aria props. */
export const LAYOUT_TYPES: ReadonlySet<ComponentType> = new Set([
  'Box',
  'Stack',
  'HStack',
  'VStack',
  'Grid',
  'Card',
  'List',
]);

/** Props keys that are always banned regardless of component (defense in depth). */
export const BANNED_PROP_KEYS: ReadonlySet<string> = new Set([
  'className',
  'class',
  'style',
  'css',
  'dangerouslySetInnerHTML',
  'innerHTML',
  'html',
  'src',
  'srcdoc',
  'hrefLang',
  '__html',
]);

export const MAX_LIST_CHILDREN = MAX_LIST_ITEMS;

/** Resolve stable table row identity from props (rowKey column or explicit `key`). */
export function resolveTableRowKey(
  row: Record<string, unknown>,
  rowKeyColumn: string | undefined,
): string | undefined {
  if (rowKeyColumn !== undefined) {
    const v = row[rowKeyColumn];
    if (typeof v === 'string' && v.length > 0 && v.length <= 64) return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    return undefined;
  }
  const k = row['key'];
  if (typeof k === 'string' && k.length > 0 && k.length <= 64) return k;
  return undefined;
}
