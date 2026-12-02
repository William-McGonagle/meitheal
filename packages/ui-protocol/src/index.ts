/**
 * @meitheal/ui-protocol — versioned component/action wire format.
 *
 * Safety decisions (enforced by validateUiTree):
 * - Closed component registry; unknown types rejected.
 * - No raw CSS, className, style objects, dangerouslySetInnerHTML, or event-handler strings.
 * - Image sources are allowlisted only (pinned artifact digest+path, or small base64 raster).
 *   Never arbitrary URLs, SVG, remote hosts, or `src` props.
 * - No iframe / script / object / embed components (omitted entirely).
 * - No Markdown (raw or AST) — text is plain text only; XSS payloads are inert strings.
 * - Links are internal routes (`/...`) by default; external https requires host flag.
 * - javascript:/data:/vbscript:/file:/blob: and protocol-relative URLs always rejected.
 * - Actions are named IDs only; args/form values are bounded JSON.
 * - Dialog open state is host-owned (driven by app state); focus/return are host duties.
 * - Trees are depth/size bounded; validation is iterative (no stack overflow on hostile depth).
 */

export {
  UI_PROTOCOL_VERSION,
  SUPPORTED_UI_PROTOCOL_VERSIONS,
  CLIENT_UI_PROTOCOL_RANGE,
  uiProtocolVersionSchema,
  negotiateUiProtocol,
  type UiProtocolVersion,
  type UiProtocolNegotiationRequest,
  type UiProtocolServerInfo,
} from './version.js';

export {
  MAX_TREE_DEPTH,
  MAX_NODE_COUNT,
  MAX_CHILDREN_PER_NODE,
  MAX_STRING_LENGTH,
  MAX_TABLE_ROWS,
  MAX_TABLE_COLUMNS,
  MAX_ACTION_ARGS_BYTES,
  MAX_PATCH_OPS,
  MAX_SERIALIZED_BYTES,
  MAX_JSON_DEPTH,
  MAX_FORM_FIELDS,
  MAX_SELECT_OPTIONS,
  MAX_TAB_ITEMS,
  MAX_LIST_ITEMS,
  MAX_NODE_ID_LENGTH,
  MAX_ACTION_ID_LENGTH,
  MAX_ROUTE_LENGTH,
  MAX_TOAST_LENGTH,
  MAX_DIALOG_DEPTH,
  MAX_IMAGE_DATA_BYTES,
  MAX_IMAGE_BASE64_LENGTH,
  MAX_IMAGE_PATH_LENGTH,
  MAX_GRID_CHILDREN,
  MAX_DIALOG_CHILDREN,
} from './limits.js';

export {
  gapTokenSchema,
  sizeTokenSchema,
  toneTokenSchema,
  alignTokenSchema,
  justifyTokenSchema,
  textVariantSchema,
  headingLevelSchema,
  buttonVariantSchema,
  badgeVariantSchema,
  columnCountTokenSchema,
  responsiveColumnsSchema,
  gridColumnsSchema,
  maxWidthTokenSchema,
  tableDensitySchema,
  semanticRoleSchema,
  imageMediaTypeSchema,
  type GapToken,
  type SizeToken,
  type ToneToken,
  type AlignToken,
  type JustifyToken,
  type TextVariant,
  type HeadingLevel,
  type ButtonVariant,
  type BadgeVariant,
  type ColumnCountToken,
  type ResponsiveColumns,
  type GridColumns,
  type MaxWidthToken,
  type TableDensity,
  type SemanticRole,
  type ImageMediaType,
} from './tokens.js';

export {
  sanitizeText,
  isSafePlainText,
  isUnsafeUrl,
  isInternalRoute,
  isAllowedExternalHttps,
} from './text.js';

export {
  ACTION_ID_PATTERN,
  actionIdSchema,
  actionRefSchema,
  boundedJsonValueSchema,
  isBoundedJsonValue,
  measureActionArgsBytes,
  actionArgsWithinLimit,
  type ActionId,
  type ActionRef,
} from './action-ref.js';

export {
  COMPONENT_TYPES,
  COMPONENT_PROPS_SCHEMAS,
  FORM_CONTROL_TYPES,
  LEAF_TYPES,
  LAYOUT_TYPES,
  BANNED_PROP_KEYS,
  componentTypeSchema,
  resolveTableRowKey,
  imageSourceSchema,
  imageArtifactSourceSchema,
  imageDataSourceSchema,
  type ComponentType,
} from './components.js';

export {
  COMPONENT_REGISTRY,
  COMPONENT_REGISTRY_LIST,
  assertRegistryComplete,
  type ComponentDescriptor,
  type PropDescriptor,
  type PropValueType,
  type ChildrenPolicy,
} from './registry.js';

export {
  nodeIdSchema,
  uiNodeStructuralSchema,
  uiTreeSchema,
  isKnownComponentType,
  type NodeId,
  type UiNode,
  type UiTree,
} from './tree.js';

export { measureTree, type TreeMetrics } from './measure.js';

export {
  validateUiTree,
  isValidUiTree,
  type UiDiagnostic,
  type DiagnosticCode,
  type ValidateUiTreeOptions,
  type ValidateUiTreeResult,
} from './validate.js';

export {
  patchOpSchema,
  patchSchema,
  applyPatch,
  type PatchOp,
  type UiPatch,
  type ApplyPatchResult,
} from './patch.js';

export {
  stateVersionSchema,
  checkStateVersion,
  hostToAppEventSchema,
  hostMountEventSchema,
  hostActionEventSchema,
  hostInputChangeEventSchema,
  hostUnmountEventSchema,
  appToHostMessageSchema,
  appRenderMessageSchema,
  appPatchMessageSchema,
  appNavigateMessageSchema,
  appToastMessageSchema,
  appErrorMessageSchema,
  parseHostToAppEvent,
  parseAppToHostMessage,
  type StateVersion,
  type StateVersionCheck,
  type HostToAppEvent,
  type AppToHostMessage,
} from './messages.js';

export { canonicalizeTree, treeDigest } from './digest.js';
