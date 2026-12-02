import {
  BANNED_PROP_KEYS,
  COMPONENT_PROPS_SCHEMAS,
  FORM_CONTROL_TYPES,
  LEAF_TYPES,
  resolveTableRowKey,
  type ComponentType,
} from './components.js';
import {
  MAX_CHILDREN_PER_NODE,
  MAX_DIALOG_CHILDREN,
  MAX_DIALOG_DEPTH,
  MAX_GRID_CHILDREN,
  MAX_IMAGE_DATA_BYTES,
  MAX_NODE_COUNT,
  MAX_SERIALIZED_BYTES,
  MAX_STRING_LENGTH,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TREE_DEPTH,
} from './limits.js';
import { measureTree } from './measure.js';
import { actionArgsWithinLimit, actionRefSchema } from './action-ref.js';
import { COMPONENT_REGISTRY } from './registry.js';
import { isAllowedExternalHttps, isInternalRoute, isSafePlainText, isUnsafeUrl } from './text.js';
import { isKnownComponentType, nodeIdSchema, type UiNode } from './tree.js';

export type DiagnosticCode =
  | 'INVALID_TREE'
  | 'UNKNOWN_TYPE'
  | 'UNKNOWN_PROP'
  | 'BANNED_PROP'
  | 'INVALID_PROPS'
  | 'INVALID_CHILDREN'
  | 'DEPTH_EXCEEDED'
  | 'NODE_COUNT_EXCEEDED'
  | 'CHILDREN_EXCEEDED'
  | 'STRING_TOO_LONG'
  | 'TABLE_LIMIT'
  | 'SERIALIZED_SIZE'
  | 'DUPLICATE_KEY'
  | 'UNDECLARED_ACTION'
  | 'UNSAFE_URL'
  | 'UNSAFE_TEXT'
  | 'A11Y_LABEL'
  | 'A11Y_CAPTION'
  | 'FORM_CONTEXT'
  | 'ACTION_ARGS_SIZE'
  | 'LEAF_CHILDREN'
  | 'INVALID_NODE_ID'
  | 'DIALOG_NESTING'
  | 'IMAGE_SOURCE'
  | 'DANGLING_ARIA'
  | 'ROW_KEY'
  | 'FIELD_CHILDREN';

export interface UiDiagnostic {
  readonly path: string;
  readonly code: DiagnosticCode;
  readonly message: string;
}

export interface ValidateUiTreeOptions {
  /** When set, every actionRef.action must be in this set. */
  readonly declaredActions?: ReadonlySet<string>;
  /** Host-controlled: allow Link href that are https:// URLs with external: true. */
  readonly allowExternalHttpsLinks?: boolean;
  /** Skip serialized size check (useful for unit tests of other rules). */
  readonly skipSerializedSize?: boolean;
}

export interface ValidateUiTreeResult {
  readonly ok: boolean;
  readonly diagnostics: readonly UiDiagnostic[];
}

interface WalkFrame {
  node: unknown;
  path: string;
  depth: number;
  inForm: boolean;
  dialogDepth: number;
  siblingKeys: Set<string>;
}

interface AriaRefPending {
  path: string;
  refId: string;
}

function diag(path: string, code: DiagnosticCode, message: string): UiDiagnostic {
  return { path, code, message };
}

function pathChild(path: string, index: number): string {
  return `${path}/children/${index}`;
}

function collectStringIssues(path: string, value: unknown, out: UiDiagnostic[]): void {
  if (typeof value !== 'string') return;
  if (value.length > MAX_STRING_LENGTH) {
    out.push(diag(path, 'STRING_TOO_LONG', `String exceeds ${MAX_STRING_LENGTH} characters`));
  }
  if (!isSafePlainText(value, Math.max(value.length, MAX_STRING_LENGTH))) {
    out.push(
      diag(path, 'UNSAFE_TEXT', 'Text contains unsafe control characters or lone surrogates'),
    );
  }
}

function validateOneActionRef(
  path: string,
  raw: unknown,
  declared: ReadonlySet<string> | undefined,
  out: UiDiagnostic[],
): void {
  const parsed = actionRefSchema.safeParse(raw);
  if (!parsed.success) {
    out.push(diag(path, 'INVALID_PROPS', 'Invalid action reference'));
    return;
  }
  if (!actionArgsWithinLimit(parsed.data.args)) {
    out.push(diag(path, 'ACTION_ARGS_SIZE', 'Action args exceed byte limit'));
  }
  if (declared !== undefined && !declared.has(parsed.data.action)) {
    out.push(diag(path, 'UNDECLARED_ACTION', `Action "${parsed.data.action}" is not declared`));
  }
}

function validateActionRefs(
  path: string,
  props: Record<string, unknown>,
  declared: ReadonlySet<string> | undefined,
  out: UiDiagnostic[],
): void {
  for (const key of ['onClick', 'onSubmit', 'onChange', 'onClose'] as const) {
    if (!(key in props)) continue;
    validateOneActionRef(`${path}/props/${key}`, props[key], declared, out);
  }

  // EmptyState.actions[].onClick (protocol 1.2)
  const actions = props['actions'];
  if (Array.isArray(actions)) {
    for (let i = 0; i < actions.length; i += 1) {
      const item = actions[i];
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const onClick = (item as Record<string, unknown>)['onClick'];
      if (onClick !== undefined) {
        validateOneActionRef(`${path}/props/actions/${i}/onClick`, onClick, declared, out);
      }
    }
  }
}

function validateLink(
  path: string,
  props: Record<string, unknown>,
  allowExternal: boolean,
  out: UiDiagnostic[],
): void {
  const href = props['href'];
  if (typeof href !== 'string') return;
  if (isUnsafeUrl(href)) {
    out.push(diag(`${path}/props/href`, 'UNSAFE_URL', 'URL scheme is not allowed'));
    return;
  }
  const external = props['external'] === true;
  if (external) {
    if (!allowExternal) {
      out.push(
        diag(
          `${path}/props/href`,
          'UNSAFE_URL',
          'External links require host allowExternalHttpsLinks',
        ),
      );
      return;
    }
    if (!isAllowedExternalHttps(href)) {
      out.push(diag(`${path}/props/href`, 'UNSAFE_URL', 'External link must be https://'));
    }
    return;
  }
  if (!isInternalRoute(href)) {
    out.push(
      diag(
        `${path}/props/href`,
        'UNSAFE_URL',
        'Link href must be an internal route starting with /',
      ),
    );
  }
}

function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function validateImage(path: string, props: Record<string, unknown>, out: UiDiagnostic[]): void {
  const source = props['source'];
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    out.push(diag(`${path}/props/source`, 'IMAGE_SOURCE', 'Image source must be an object'));
    return;
  }
  const src = source as Record<string, unknown>;
  const kind = src['kind'];
  if (kind === 'artifact') {
    // Schema already checked shape; reject URL-like paths defensively
    const p = src['path'];
    if (typeof p === 'string' && (p.includes('://') || p.startsWith('//'))) {
      out.push(
        diag(`${path}/props/source/path`, 'IMAGE_SOURCE', 'Artifact path must not be a URL'),
      );
    }
    return;
  }
  if (kind === 'data') {
    const mediaType = src['mediaType'];
    if (mediaType === 'image/svg+xml') {
      out.push(
        diag(`${path}/props/source/mediaType`, 'IMAGE_SOURCE', 'SVG images are not allowed'),
      );
    }
    const b64 = src['base64'];
    if (typeof b64 === 'string') {
      const bytes = decodedBase64Bytes(b64);
      if (bytes > MAX_IMAGE_DATA_BYTES) {
        out.push(
          diag(
            `${path}/props/source/base64`,
            'IMAGE_SOURCE',
            `Image data exceeds ${MAX_IMAGE_DATA_BYTES} bytes`,
          ),
        );
      }
    }
    return;
  }
  out.push(
    diag(
      `${path}/props/source`,
      'IMAGE_SOURCE',
      'Image source kind must be "artifact" or "data" (no URLs)',
    ),
  );
}

function validateTableLimits(
  path: string,
  props: Record<string, unknown>,
  out: UiDiagnostic[],
): void {
  const columns = props['columns'];
  const rows = props['rows'];
  if (Array.isArray(columns) && columns.length > MAX_TABLE_COLUMNS) {
    out.push(
      diag(`${path}/props/columns`, 'TABLE_LIMIT', `Table columns exceed ${MAX_TABLE_COLUMNS}`),
    );
  }
  if (Array.isArray(rows) && rows.length > MAX_TABLE_ROWS) {
    out.push(diag(`${path}/props/rows`, 'TABLE_LIMIT', `Table rows exceed ${MAX_TABLE_ROWS}`));
  }

  if (!Array.isArray(rows)) return;

  const rowKeyColumn = typeof props['rowKey'] === 'string' ? props['rowKey'] : undefined;
  if (rowKeyColumn !== undefined && Array.isArray(columns)) {
    const colKeys = new Set(
      columns
        .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
        .map((c) => c['key'])
        .filter((k): k is string => typeof k === 'string'),
    );
    if (!colKeys.has(rowKeyColumn)) {
      out.push(
        diag(
          `${path}/props/rowKey`,
          'ROW_KEY',
          `rowKey "${rowKeyColumn}" does not match any column key`,
        ),
      );
    }
  }

  const seen = new Set<string>();
  let anyExplicitKey = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (typeof record['key'] === 'string') anyExplicitKey = true;
    const key = resolveTableRowKey(record, rowKeyColumn);
    if (rowKeyColumn !== undefined || anyExplicitKey || key !== undefined) {
      if (key === undefined) {
        if (rowKeyColumn !== undefined || anyExplicitKey) {
          out.push(diag(`${path}/props/rows/${i}`, 'ROW_KEY', 'Table row is missing a stable key'));
        }
        continue;
      }
      if (seen.has(key)) {
        out.push(
          diag(`${path}/props/rows/${i}`, 'DUPLICATE_KEY', `Duplicate table row key "${key}"`),
        );
      } else {
        seen.add(key);
      }
    }
  }

  // Second pass when explicit keys appeared mid-scan: ensure every row has a key
  if (rowKeyColumn === undefined && anyExplicitKey) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
      const key = resolveTableRowKey(row as Record<string, unknown>, undefined);
      if (key === undefined) {
        out.push(diag(`${path}/props/rows/${i}`, 'ROW_KEY', 'Table row is missing a stable key'));
      }
    }
  }
}

function validateTableRichCells(
  path: string,
  props: Record<string, unknown>,
  allowExternal: boolean,
  out: UiDiagnostic[],
): void {
  const rows = props['rows'];
  if (!Array.isArray(rows)) return;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const [col, cell] of Object.entries(row as Record<string, unknown>)) {
      if (cell === null || typeof cell !== 'object' || Array.isArray(cell)) continue;
      const rec = cell as Record<string, unknown>;
      if (rec['kind'] !== 'link') continue;
      validateLink(`${path}/props/rows/${i}/${col}`, { href: rec['href'] }, allowExternal, out);
    }
  }
}

function validateFieldChildren(path: string, childrenRaw: unknown, out: UiDiagnostic[]): void {
  if (childrenRaw === undefined) {
    out.push(diag(path, 'FIELD_CHILDREN', 'Field requires exactly one form-control child'));
    return;
  }
  if (!Array.isArray(childrenRaw)) return;
  if (childrenRaw.length !== 1) {
    out.push(
      diag(
        path,
        'FIELD_CHILDREN',
        `Field requires exactly one form-control child (got ${childrenRaw.length})`,
      ),
    );
    return;
  }
  const child = childrenRaw[0];
  if (child === null || typeof child !== 'object' || Array.isArray(child)) {
    out.push(diag(path, 'FIELD_CHILDREN', 'Field child must be a UI node'));
    return;
  }
  const childType = (child as Record<string, unknown>)['type'];
  if (typeof childType !== 'string' || !FORM_CONTROL_TYPES.has(childType as ComponentType)) {
    out.push(
      diag(path, 'FIELD_CHILDREN', 'Field child must be a form control (TextInput, Select, …)'),
    );
  }
}

/**
 * Validate a UI tree. Never throws on hostile input. Collects ALL diagnostics.
 * Traversal is iterative with an explicit depth guard.
 */
export function validateUiTree(
  tree: unknown,
  options: ValidateUiTreeOptions = {},
): ValidateUiTreeResult {
  const diagnostics: UiDiagnostic[] = [];

  if (tree === null || typeof tree !== 'object' || Array.isArray(tree)) {
    return {
      ok: false,
      diagnostics: [diag('$', 'INVALID_TREE', 'Tree must be a non-null object node')],
    };
  }

  const metrics = measureTree(tree);
  if (metrics.depth > MAX_TREE_DEPTH) {
    diagnostics.push(
      diag('$', 'DEPTH_EXCEEDED', `Tree depth ${metrics.depth} exceeds ${MAX_TREE_DEPTH}`),
    );
  }
  if (metrics.nodeCount > MAX_NODE_COUNT) {
    diagnostics.push(
      diag('$', 'NODE_COUNT_EXCEEDED', `Node count ${metrics.nodeCount} exceeds ${MAX_NODE_COUNT}`),
    );
  }
  if (!options.skipSerializedSize && metrics.serializedBytes > MAX_SERIALIZED_BYTES) {
    diagnostics.push(
      diag(
        '$',
        'SERIALIZED_SIZE',
        `Serialized size ${metrics.serializedBytes} exceeds ${MAX_SERIALIZED_BYTES}`,
      ),
    );
  }

  // Cap walk when depth is absurd so we still return without hanging forever.
  const maxWalkDepth = MAX_TREE_DEPTH + 2;
  const maxWalkNodes = MAX_NODE_COUNT + 50;

  const allNodeIds = new Set<string>();
  const pendingAriaRefs: AriaRefPending[] = [];

  const stack: WalkFrame[] = [
    {
      node: tree,
      path: '$',
      depth: 1,
      inForm: false,
      dialogDepth: 0,
      siblingKeys: new Set(),
    },
  ];
  let walked = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    walked++;
    if (walked > maxWalkNodes) {
      diagnostics.push(
        diag(frame.path, 'NODE_COUNT_EXCEEDED', 'Stopped walk after exceeding node budget'),
      );
      break;
    }

    const { node, path, depth, inForm, dialogDepth } = frame;

    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      diagnostics.push(diag(path, 'INVALID_TREE', 'Node must be a plain object'));
      continue;
    }

    const record = node as Record<string, unknown>;
    const typeRaw = record['type'];
    const propsRaw = record['props'];
    const childrenRaw = record['children'];
    const idRaw = record['id'];

    // Reject unexpected top-level keys beyond id/type/props/children
    for (const key of Object.keys(record)) {
      if (key !== 'id' && key !== 'type' && key !== 'props' && key !== 'children') {
        diagnostics.push(diag(path, 'UNKNOWN_PROP', `Unknown node field "${key}"`));
      }
    }

    if (idRaw !== undefined) {
      const idParsed = nodeIdSchema.safeParse(idRaw);
      if (!idParsed.success) {
        diagnostics.push(diag(`${path}/id`, 'INVALID_NODE_ID', 'Invalid stable node id'));
      } else if (frame.siblingKeys.has(idParsed.data)) {
        diagnostics.push(
          diag(`${path}/id`, 'DUPLICATE_KEY', `Duplicate sibling key "${idParsed.data}"`),
        );
      } else {
        frame.siblingKeys.add(idParsed.data);
        allNodeIds.add(idParsed.data);
      }
    }

    if (typeof typeRaw !== 'string') {
      diagnostics.push(diag(`${path}/type`, 'INVALID_TREE', 'Node type must be a string'));
      continue;
    }

    if (!isKnownComponentType(typeRaw)) {
      diagnostics.push(diag(`${path}/type`, 'UNKNOWN_TYPE', `Unknown component type "${typeRaw}"`));
      // Still walk children to collect more diagnostics, but skip props schema.
    }

    if (propsRaw === null || typeof propsRaw !== 'object' || Array.isArray(propsRaw)) {
      diagnostics.push(diag(`${path}/props`, 'INVALID_PROPS', 'props must be a plain object'));
      continue;
    }

    const props = propsRaw as Record<string, unknown>;

    for (const key of Object.keys(props)) {
      if (BANNED_PROP_KEYS.has(key)) {
        diagnostics.push(
          diag(`${path}/props/${key}`, 'BANNED_PROP', `Prop "${key}" is not allowed`),
        );
      }
      // Event-handler strings / function smuggling
      if (
        /^on[A-Z]/.test(key) &&
        key !== 'onClick' &&
        key !== 'onSubmit' &&
        key !== 'onChange' &&
        key !== 'onClose'
      ) {
        diagnostics.push(
          diag(`${path}/props/${key}`, 'BANNED_PROP', `Event prop "${key}" is not allowed`),
        );
      }
      if (
        (key === 'onClick' || key === 'onSubmit' || key === 'onChange' || key === 'onClose') &&
        typeof props[key] === 'string'
      ) {
        diagnostics.push(
          diag(
            `${path}/props/${key}`,
            'BANNED_PROP',
            'Event handlers must be action references, not strings',
          ),
        );
      }
    }

    if (isKnownComponentType(typeRaw)) {
      const type = typeRaw as ComponentType;
      const schema = COMPONENT_PROPS_SCHEMAS[type];
      const parsed = schema.safeParse(props);
      if (!parsed.success) {
        // Distinguish unknown props vs other issues
        for (const issue of parsed.error.issues) {
          const propPath = issue.path.length > 0 ? String(issue.path[0]) : '';
          if (issue.code === 'unrecognized_keys') {
            diagnostics.push(
              diag(
                `${path}/props`,
                'UNKNOWN_PROP',
                issue.message || `Unrecognized props on ${type}`,
              ),
            );
          } else if (
            (type === 'TextInput' ||
              type === 'NumberInput' ||
              type === 'TextArea' ||
              type === 'Select' ||
              type === 'Checkbox' ||
              type === 'Switch' ||
              type === 'DateInput' ||
              type === 'Button' ||
              type === 'Spinner' ||
              type === 'Badge' ||
              type === 'Link' ||
              type === 'Field') &&
            propPath === 'label' &&
            (issue.code === 'invalid_type' || issue.code === 'too_small')
          ) {
            diagnostics.push(
              diag(`${path}/props/label`, 'A11Y_LABEL', `${type} requires a non-empty label`),
            );
          } else if (
            type === 'Table' &&
            propPath === 'caption' &&
            (issue.code === 'invalid_type' || issue.code === 'too_small')
          ) {
            diagnostics.push(
              diag(`${path}/props/caption`, 'A11Y_CAPTION', 'Table requires a caption'),
            );
          } else if (
            type === 'Image' &&
            propPath === 'alt' &&
            (issue.code === 'invalid_type' || issue.code === 'too_small')
          ) {
            diagnostics.push(
              diag(`${path}/props/alt`, 'A11Y_LABEL', 'Image requires non-empty alt text'),
            );
          } else if (type === 'Image' && (propPath === 'source' || issue.path[0] === 'source')) {
            diagnostics.push(
              diag(
                `${path}/props${propPath ? `/${issue.path.map(String).join('/')}` : ''}`,
                'IMAGE_SOURCE',
                issue.message,
              ),
            );
          } else {
            diagnostics.push(
              diag(
                `${path}/props${propPath ? `/${propPath}` : ''}`,
                'INVALID_PROPS',
                issue.message,
              ),
            );
          }
        }
      }

      const registry = COMPONENT_REGISTRY[type];
      if (registry.a11y.requiresLabel) {
        const label = props['label'];
        if (typeof label !== 'string' || label.length === 0) {
          // may already have been reported via schema; ensure code is present
          if (
            !diagnostics.some((d) => d.path === `${path}/props/label` && d.code === 'A11Y_LABEL')
          ) {
            diagnostics.push(
              diag(`${path}/props/label`, 'A11Y_LABEL', `${type} requires a non-empty label`),
            );
          }
        }
      }
      if (registry.a11y.requiresCaption) {
        const caption = props['caption'];
        if (typeof caption !== 'string' || caption.length === 0) {
          if (
            !diagnostics.some(
              (d) => d.path === `${path}/props/caption` && d.code === 'A11Y_CAPTION',
            )
          ) {
            diagnostics.push(
              diag(`${path}/props/caption`, 'A11Y_CAPTION', 'Table requires a caption'),
            );
          }
        }
      }

      if (FORM_CONTROL_TYPES.has(type) && !inForm) {
        diagnostics.push(diag(path, 'FORM_CONTEXT', `${type} must be nested inside a Form`));
      }

      if (type === 'Link') {
        validateLink(path, props, options.allowExternalHttpsLinks === true, diagnostics);
      }
      if (type === 'Table') {
        validateTableLimits(path, props, diagnostics);
        validateTableRichCells(path, props, options.allowExternalHttpsLinks === true, diagnostics);
      }
      if (type === 'Image') {
        const alt = props['alt'];
        if (typeof alt !== 'string' || alt.length === 0) {
          if (!diagnostics.some((d) => d.path === `${path}/props/alt` && d.code === 'A11Y_LABEL')) {
            diagnostics.push(
              diag(`${path}/props/alt`, 'A11Y_LABEL', 'Image requires non-empty alt text'),
            );
          }
        }
        if (parsed.success) {
          validateImage(path, props, diagnostics);
        }
      }
      if (type === 'Dialog') {
        const nextDepth = dialogDepth + 1;
        if (nextDepth > MAX_DIALOG_DEPTH) {
          diagnostics.push(
            diag(path, 'DIALOG_NESTING', `Dialog nesting exceeds max depth ${MAX_DIALOG_DEPTH}`),
          );
        }
      }
      if (type === 'Field') {
        validateFieldChildren(path, childrenRaw, diagnostics);
      }

      const ariaDescribedBy = props['ariaDescribedBy'];
      if (typeof ariaDescribedBy === 'string') {
        pendingAriaRefs.push({ path: `${path}/props/ariaDescribedBy`, refId: ariaDescribedBy });
      }

      validateActionRefs(path, props, options.declaredActions, diagnostics);

      // Scan string props for unsafe text
      for (const [k, v] of Object.entries(props)) {
        if (typeof v === 'string') {
          collectStringIssues(`${path}/props/${k}`, v, diagnostics);
        }
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            const item = v[i];
            if (item !== null && typeof item === 'object') {
              for (const [ik, iv] of Object.entries(item as Record<string, unknown>)) {
                if (typeof iv === 'string') {
                  collectStringIssues(`${path}/props/${k}/${i}/${ik}`, iv, diagnostics);
                }
              }
            }
          }
        }
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && k === 'source') {
          for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) {
            if (typeof iv === 'string' && ik !== 'base64') {
              collectStringIssues(`${path}/props/source/${ik}`, iv, diagnostics);
            }
          }
        }
      }
    } else {
      // Unknown type: still reject banned props and scan strings
      for (const [k, v] of Object.entries(props)) {
        if (typeof v === 'string') collectStringIssues(`${path}/props/${k}`, v, diagnostics);
      }
    }

    // Children
    if (childrenRaw !== undefined) {
      if (!Array.isArray(childrenRaw)) {
        diagnostics.push(diag(`${path}/children`, 'INVALID_CHILDREN', 'children must be an array'));
        continue;
      }
      if (childrenRaw.length > MAX_CHILDREN_PER_NODE) {
        diagnostics.push(
          diag(
            `${path}/children`,
            'CHILDREN_EXCEEDED',
            `Children count exceeds ${MAX_CHILDREN_PER_NODE}`,
          ),
        );
      }
      if (
        typeof typeRaw === 'string' &&
        typeRaw === 'Grid' &&
        childrenRaw.length > MAX_GRID_CHILDREN
      ) {
        diagnostics.push(
          diag(
            `${path}/children`,
            'CHILDREN_EXCEEDED',
            `Grid children exceed ${MAX_GRID_CHILDREN}`,
          ),
        );
      }
      if (
        typeof typeRaw === 'string' &&
        typeRaw === 'Dialog' &&
        childrenRaw.length > MAX_DIALOG_CHILDREN
      ) {
        diagnostics.push(
          diag(
            `${path}/children`,
            'CHILDREN_EXCEEDED',
            `Dialog children exceed ${MAX_DIALOG_CHILDREN}`,
          ),
        );
      }
      if (typeof typeRaw === 'string' && isKnownComponentType(typeRaw) && LEAF_TYPES.has(typeRaw)) {
        if (childrenRaw.length > 0) {
          diagnostics.push(diag(path, 'LEAF_CHILDREN', `${typeRaw} must not have children`));
        }
      }

      if (depth >= maxWalkDepth) {
        diagnostics.push(
          diag(path, 'DEPTH_EXCEEDED', `Stopped descending past depth ${maxWalkDepth}`),
        );
        continue;
      }

      const childInForm = inForm || (typeof typeRaw === 'string' && typeRaw === 'Form');
      const childDialogDepth =
        typeof typeRaw === 'string' && typeRaw === 'Dialog' ? dialogDepth + 1 : dialogDepth;
      const siblingKeys = new Set<string>();

      // Push in reverse so index order is preserved when popping
      const limit = Math.min(childrenRaw.length, MAX_CHILDREN_PER_NODE + 1);
      for (let i = limit - 1; i >= 0; i--) {
        stack.push({
          node: childrenRaw[i],
          path: pathChild(path, i),
          depth: depth + 1,
          inForm: childInForm,
          dialogDepth: childDialogDepth,
          siblingKeys,
        });
      }
    } else if (typeof typeRaw === 'string' && typeRaw === 'Field') {
      // already reported in validateFieldChildren when children undefined
    }
  }

  for (const ref of pendingAriaRefs) {
    if (!allNodeIds.has(ref.refId)) {
      diagnostics.push(
        diag(
          ref.path,
          'DANGLING_ARIA',
          `ariaDescribedBy references unknown node id "${ref.refId}"`,
        ),
      );
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
}

/** Convenience: tree is valid under default options. */
export function isValidUiTree(tree: unknown, options?: ValidateUiTreeOptions): tree is UiNode {
  return validateUiTree(tree, options).ok;
}
