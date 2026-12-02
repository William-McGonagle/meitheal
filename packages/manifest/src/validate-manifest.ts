import { PlatformError, isValidVersion } from '@meitheal/contracts';
import { operationSchema, parseResourcePattern } from '@meitheal/policy';
import { z } from 'zod';
import { AUTH_MODES } from './auth-mode.js';
import { isKnownCapabilityId } from './capabilities.js';
import { CONFIG_VALUE_TYPES } from './configuration.js';
import { INTERFACE_ROUTE_PATTERN, INTERFACE_KINDS } from './define-interface.js';
import { EXTENSION_ID_PATTERN } from './define-extension.js';
import { SLOT_KINDS, SLOT_MULTIPLICITIES } from './slots.js';
import { COMPONENT_TYPES } from '@meitheal/ui-protocol';
import { diagnostic, type ManifestDiagnostic } from './errors.js';
import { freezeDeep } from './freeze.js';
import {
  CONFIG_KEY_PATTERN,
  ENTRY_FILE_PATTERN,
  FORBIDDEN_KEYS,
  MANIFEST_VERSION,
  MAX_APP_DEPENDENCIES,
  MAX_CAPABILITY_REQUIREMENTS,
  MAX_CONFIG_KEYS,
  MAX_CONTRACT_DEPENDENCIES,
  MAX_EVENTS,
  MAX_EXTENSIONS,
  MAX_CONTRIBUTIONS_PER_EXTENSION,
  MAX_INTERFACE_ADAPTERS,
  MAX_ROUTE_LENGTH,
  MAX_SLOT_ACTIONS,
  MAX_SLOT_CONTRIBUTIONS,
  MAX_FUNCTION_ERRORS,
  MAX_FUNCTIONS,
  MAX_GRANTS,
  MAX_HTTP_ROUTES,
  MAX_INTERFACE_FUNCTIONS,
  MAX_INTERFACES,
  MAX_MIGRATION_FILES,
  MAX_NAME_LENGTH,
  MAX_SCHEMAS,
  MAX_STRING_LENGTH,
  MAX_SURFACE_SLOTS,
  MAX_VIEWS,
  MAX_WORKFLOWS,
  RESERVED_PREFIX,
  SURFACE_SLOT_PATTERN,
} from './limits.js';
import type { AppManifest } from './manifest-types.js';
import { isValidBoundedRange } from './semver-range.js';

const slug = z
  .string()
  .max(256)
  .regex(/^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/);

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const capabilityReqSchema = z
  .object({
    id: z.string(),
    minProtocol: z.string().optional(),
    optional: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isKnownCapabilityId(v.id)) {
      ctx.addIssue({ code: 'custom', message: `unknown capability id "${v.id}"`, path: ['id'] });
    }
    if (v.minProtocol !== undefined && !isValidVersion(v.minProtocol)) {
      ctx.addIssue({
        code: 'custom',
        message: 'minProtocol must be strict semver',
        path: ['minProtocol'],
      });
    }
  });

const grantSchema = z
  .object({
    resource: z.string().min(1).max(258),
    operations: z.array(operationSchema).min(1).max(6),
    fields: z.array(z.string().min(1).max(128)).min(1).max(512).nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!parseResourcePattern(v.resource)) {
      ctx.addIssue({
        code: 'custom',
        message: `invalid resource pattern "${v.resource}"`,
        path: ['resource'],
      });
    }
  });

const versionedDepSchema = z
  .object({
    id: slug,
    range: z.string(),
    optional: z.boolean(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidBoundedRange(v.range)) {
      ctx.addIssue({ code: 'custom', message: 'invalid bounded range', path: ['range'] });
    }
    if (v.id.toLowerCase().startsWith(RESERVED_PREFIX)) {
      ctx.addIssue({ code: 'custom', message: 'reserved prefix', path: ['id'] });
    }
  });

const jsonSchemaValue: z.ZodType<{ readonly [key: string]: unknown }> = z.record(
  z.string(),
  z.unknown(),
);

const functionProvideSchema = z
  .object({
    id: slug,
    version: z.string(),
    inputSchema: jsonSchemaValue,
    inputDigest: digest,
    outputSchema: jsonSchemaValue,
    outputDigest: digest,
    errors: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).max(MAX_FUNCTION_ERRORS),
    grants: z.array(grantSchema).max(MAX_GRANTS),
    requires: z.array(capabilityReqSchema).max(MAX_CAPABILITY_REQUIREMENTS),
    authMode: z.enum(AUTH_MODES).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
  });

const eventProvideSchema = z
  .object({
    id: slug,
    version: z.string(),
    payloadSchema: jsonSchemaValue,
    payloadDigest: digest,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
  });

const actionIdString = z.string().regex(/^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/);
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const stringMap = (key: z.ZodType<string>, value: z.ZodType<string>) =>
  z
    .record(key as z.ZodString, value)
    .refine((m) => Object.keys(m).length <= 32, 'too many entries');

const slotActionSchema = z
  .object({
    id: actionIdString,
    description: z.string().max(256).optional(),
    inputSchema: jsonSchemaValue.optional(),
  })
  .strict();

const slotSchema = z
  .object({
    id: z.string().regex(SURFACE_SLOT_PATTERN),
    kind: z.enum(SLOT_KINDS),
    accepts: z.array(z.enum(COMPONENT_TYPES)).min(1).max(COMPONENT_TYPES.length),
    multiplicity: z.enum(SLOT_MULTIPLICITIES),
    max: z.number().int().min(1).max(MAX_SLOT_CONTRIBUTIONS),
    required: z.boolean(),
    actions: z.array(slotActionSchema).max(MAX_SLOT_ACTIONS),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.multiplicity === 'one' && v.max !== 1) {
      ctx.addIssue({ code: 'custom', message: 'multiplicity "one" requires max 1', path: ['max'] });
    }
  });

const adapterSchema = z
  .object({
    from: z.string(),
    context: z
      .object({
        rename: stringMap(fieldName, fieldName).optional(),
        drop: z.array(fieldName).max(32).optional(),
        defaults: z.record(fieldName, z.unknown()).optional(),
      })
      .strict()
      .optional(),
    slots: stringMap(
      z.string().regex(SURFACE_SLOT_PATTERN),
      z.string().regex(SURFACE_SLOT_PATTERN),
    ).optional(),
    actions: stringMap(actionIdString, actionIdString).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidBoundedRange(v.from)) {
      ctx.addIssue({ code: 'custom', message: 'invalid bounded range', path: ['from'] });
    }
  });

const interfaceProvideSchema = z
  .object({
    id: slug,
    version: z.string(),
    kind: z.enum(INTERFACE_KINDS),
    functions: z
      .array(
        z
          .object({
            id: slug,
            versionRange: z.string(),
          })
          .strict()
          .superRefine((v, ctx) => {
            if (!isValidBoundedRange(v.versionRange)) {
              ctx.addIssue({
                code: 'custom',
                message: 'invalid bounded range',
                path: ['versionRange'],
              });
            }
          }),
      )
      .max(MAX_INTERFACE_FUNCTIONS),
    surfaceSlots: z.array(z.string().regex(SURFACE_SLOT_PATTERN)).max(MAX_SURFACE_SLOTS),
    slots: z.array(slotSchema).max(MAX_SURFACE_SLOTS).optional(),
    contextSchema: jsonSchemaValue.optional(),
    contextDigest: digest.optional(),
    route: z.string().max(MAX_ROUTE_LENGTH).regex(INTERFACE_ROUTE_PATTERN).optional(),
    adapters: z.array(adapterSchema).max(MAX_INTERFACE_ADAPTERS).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
    if (v.slots !== undefined) {
      const ids = v.slots.map((s) => s.id);
      if (new Set(ids).size !== ids.length) {
        ctx.addIssue({ code: 'custom', message: 'duplicate slot id', path: ['slots'] });
      }
      if (ids.length !== v.surfaceSlots.length || !ids.every((id) => v.surfaceSlots.includes(id))) {
        ctx.addIssue({
          code: 'custom',
          message: 'surfaceSlots must match slots[].id',
          path: ['surfaceSlots'],
        });
      }
    }
    if ((v.contextSchema === undefined) !== (v.contextDigest === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'contextSchema and contextDigest go together',
        path: ['contextDigest'],
      });
    }
  });

const contributionSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    slot: z.string().regex(SURFACE_SLOT_PATTERN),
    view: z.string().regex(EXTENSION_ID_PATTERN),
    title: z.string().min(1).max(MAX_NAME_LENGTH),
    order: z.number().int().min(-1000).max(1000),
    roles: z
      .array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/))
      .min(1)
      .max(16)
      .optional(),
    uiProtocol: z.string(),
    actions: z.array(actionIdString).min(1).max(MAX_SLOT_ACTIONS).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidBoundedRange(v.uiProtocol)) {
      ctx.addIssue({ code: 'custom', message: 'invalid bounded range', path: ['uiProtocol'] });
    }
  });

const extensionProvideSchema = z
  .object({
    id: z.string().regex(EXTENSION_ID_PATTERN),
    interface: z
      .object({
        id: slug,
        range: z.string(),
      })
      .strict()
      .superRefine((v, ctx) => {
        if (!isValidBoundedRange(v.range)) {
          ctx.addIssue({ code: 'custom', message: 'invalid bounded range', path: ['range'] });
        }
      }),
    contributions: z.array(contributionSchema).min(1).max(MAX_CONTRIBUTIONS_PER_EXTENSION),
  })
  .strict()
  .superRefine((v, ctx) => {
    const ids = v.contributions.map((c) => c.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'duplicate contribution id',
        path: ['contributions'],
      });
    }
  });

const schemaProvideSchema = z
  .object({
    id: slug,
    version: z.string(),
    digest: digest,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
  });

const triggerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('event'),
      eventContractId: slug,
      versionRange: z.string(),
    })
    .strict()
    .superRefine((v, ctx) => {
      if (!isValidBoundedRange(v.versionRange)) {
        ctx.addIssue({ code: 'custom', message: 'invalid bounded range', path: ['versionRange'] });
      }
    }),
  z.object({ kind: z.literal('manual') }).strict(),
  z
    .object({
      kind: z.literal('schedule'),
      cron: z.string().min(1).max(128),
      timezone: z.string().max(64).optional(),
    })
    .strict(),
]);

const workflowProvideSchema = z
  .object({
    id: slug,
    version: z.string(),
    triggers: z.array(triggerSchema).min(1).max(16),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
  });

const configKeySchema = z
  .object({
    key: z.string().regex(CONFIG_KEY_PATTERN),
    type: z.enum(CONFIG_VALUE_TYPES),
    required: z.boolean(),
    secret: z.boolean(),
    default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
    description: z.string().max(MAX_STRING_LENGTH).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.secret && v.default !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'secret configuration keys must not declare a default',
        path: ['default'],
      });
    }
  });

/** Public HTTP path: `/` or up to 8 segments (`/v1/customers/:customerId`). */
const HTTP_ROUTE_PATH_PATTERN =
  /^(\/|(\/([a-z0-9][a-z0-9-]{0,31}|:[a-zA-Z][a-zA-Z0-9]{0,31})){1,8})$/;
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

const httpRouteSchema = z
  .object({
    id: slug,
    version: z.string(),
    path: z.string().max(MAX_ROUTE_LENGTH).regex(HTTP_ROUTE_PATH_PATTERN),
    methods: z.array(z.enum(HTTP_METHODS)).min(1).max(HTTP_METHODS.length),
    authMode: z.enum(AUTH_MODES),
    relPath: z.string().min(1).max(256),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid semver', path: ['version'] });
    }
    if (new Set(v.methods).size !== v.methods.length) {
      ctx.addIssue({ code: 'custom', message: 'duplicate method', path: ['methods'] });
    }
    if (v.relPath.includes('..') || v.relPath.startsWith('/')) {
      ctx.addIssue({ code: 'custom', message: 'invalid relPath', path: ['relPath'] });
    }
  });

const entryPointsSchema = z
  .object({
    backend: z.string().regex(ENTRY_FILE_PATTERN).max(256),
    ui: z.string().regex(ENTRY_FILE_PATTERN).max(256).optional(),
    migrations: z.array(z.string().regex(ENTRY_FILE_PATTERN).max(256)).max(MAX_MIGRATION_FILES),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.backend.includes('..') || v.backend.startsWith('/')) {
      ctx.addIssue({ code: 'custom', message: 'invalid backend path', path: ['backend'] });
    }
    if (v.ui !== undefined && (v.ui.includes('..') || v.ui.startsWith('/'))) {
      ctx.addIssue({ code: 'custom', message: 'invalid ui path', path: ['ui'] });
    }
  });

export const appManifestSchema = z
  .object({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: slug,
    name: z.string().min(1).max(MAX_NAME_LENGTH),
    version: z.string(),
    sdk: z.string(),
    requires: z.array(capabilityReqSchema).max(MAX_CAPABILITY_REQUIREMENTS),
    provides: z
      .object({
        functions: z.array(functionProvideSchema).max(MAX_FUNCTIONS),
        events: z.array(eventProvideSchema).max(MAX_EVENTS),
        interfaces: z.array(interfaceProvideSchema).max(MAX_INTERFACES),
        schemas: z.array(schemaProvideSchema).max(MAX_SCHEMAS),
        workflows: z.array(workflowProvideSchema).max(MAX_WORKFLOWS),
        extensions: z.array(extensionProvideSchema).max(MAX_EXTENSIONS).optional(),
      })
      .strict(),
    dependencies: z
      .object({
        apps: z.array(versionedDepSchema).max(MAX_APP_DEPENDENCIES),
        schemas: z.array(versionedDepSchema).max(MAX_CONTRACT_DEPENDENCIES),
        functions: z.array(versionedDepSchema).max(MAX_CONTRACT_DEPENDENCIES),
        events: z.array(versionedDepSchema).max(MAX_CONTRACT_DEPENDENCIES),
        interfaces: z.array(versionedDepSchema).max(MAX_CONTRACT_DEPENDENCIES),
      })
      .strict(),
    grants: z.array(grantSchema).max(MAX_GRANTS),
    configuration: z.array(configKeySchema).max(MAX_CONFIG_KEYS),
    views: z
      .array(
        z
          .object({
            id: slug,
            title: z.string().min(1).max(MAX_NAME_LENGTH),
            navLabel: z.string().min(1).max(MAX_NAME_LENGTH).optional(),
            route: z.string().max(MAX_ROUTE_LENGTH).regex(INTERFACE_ROUTE_PATTERN).optional(),
            implements: z
              .object({
                interface: slug,
                range: z.string(),
              })
              .strict()
              .superRefine((v, ctx) => {
                if (!isValidBoundedRange(v.range)) {
                  ctx.addIssue({
                    code: 'custom',
                    message: 'invalid bounded range',
                    path: ['range'],
                  });
                }
              })
              .optional(),
            uiMode: z.enum(['protocol', 'react-guest']).optional(),
            authMode: z.enum(AUTH_MODES).optional(),
          })
          .strict(),
      )
      .max(MAX_VIEWS)
      .optional(),
    httpRoutes: z.array(httpRouteSchema).max(MAX_HTTP_ROUTES).optional(),
    entryPoints: entryPointsSchema,
    provenance: z
      .object({
        sourceDigest: digest.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!isValidVersion(v.version)) {
      ctx.addIssue({ code: 'custom', message: 'invalid app semver', path: ['version'] });
    }
    if (!isValidBoundedRange(v.sdk)) {
      ctx.addIssue({ code: 'custom', message: 'invalid sdk bounded range', path: ['sdk'] });
    }
    if (v.id.toLowerCase().startsWith(RESERVED_PREFIX)) {
      ctx.addIssue({ code: 'custom', message: 'reserved prefix', path: ['id'] });
    }
    // Duplicate id checks within provides
    const checkDupes = (items: readonly { id: string }[], base: string) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const id = items[i]!.id;
        if (seen.has(id)) {
          ctx.addIssue({
            code: 'custom',
            message: `duplicate id "${id}"`,
            path: ['provides', base, i, 'id'],
          });
        }
        seen.add(id);
      }
    };
    checkDupes(v.provides.functions, 'functions');
    checkDupes(v.provides.events, 'events');
    checkDupes(v.provides.interfaces, 'interfaces');
    checkDupes(v.provides.schemas, 'schemas');
    checkDupes(v.provides.workflows, 'workflows');
    checkDupes(v.provides.extensions ?? [], 'extensions');
    {
      const seenRoutes = new Set<string>();
      const routes = v.httpRoutes ?? [];
      for (let i = 0; i < routes.length; i++) {
        const r = routes[i]!;
        if (seenRoutes.has(r.id)) {
          ctx.addIssue({
            code: 'custom',
            message: `duplicate id "${r.id}"`,
            path: ['httpRoutes', i, 'id'],
          });
        }
        seenRoutes.add(r.id);
      }
    }

    if (v.views) {
      for (let i = 0; i < v.views.length; i++) {
        const view = v.views[i]!;
        if (view.uiMode === 'react-guest' && v.entryPoints.ui === undefined) {
          ctx.addIssue({
            code: 'custom',
            message: 'react-guest views require entryPoints.ui',
            path: ['views', i, 'uiMode'],
          });
        }
      }
    }

    // Reject handler key if somehow present (extra keys already rejected by .strict(),
    // but also scan nested objects for forbidden keys).
    walkForbidden(v, [], ctx);
  });

function walkForbidden(
  value: unknown,
  path: (string | number)[],
  ctx: z.RefinementCtx,
  depth = 0,
): void {
  if (depth > 64 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walkForbidden(value[i], [...path, i], ctx, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || key === 'handler') {
      ctx.addIssue({
        code: 'custom',
        message: `forbidden key "${key}"`,
        path: [...path, key],
      });
    }
    walkForbidden((value as Record<string, unknown>)[key], [...path, key], ctx, depth + 1);
  }
}

export interface ValidateManifestResult {
  readonly ok: boolean;
  readonly manifest?: AppManifest;
  readonly diagnostics: readonly ManifestDiagnostic[];
}

/**
 * Strict Zod parse of an unknown value as {@link AppManifest}.
 * Returns **all** issues with JSON paths. Failures use platform error code VALIDATION_FAILED
 * when thrown via {@link assertValidManifest}.
 */
export function validateManifest(input: unknown): ValidateManifestResult {
  const result = appManifestSchema.safeParse(input);
  if (result.success) {
    return {
      ok: true,
      manifest: freezeDeep(result.data) as AppManifest,
      diagnostics: [],
    };
  }
  const diagnostics: ManifestDiagnostic[] = result.error.issues.map((issue) =>
    diagnostic(
      'VALIDATION_FAILED',
      issue.path.length === 0 ? '$' : issue.path.map(String).join('.'),
      issue.message,
    ),
  );
  return {
    ok: false,
    diagnostics: freezeDeep(diagnostics) as readonly ManifestDiagnostic[],
  };
}

/** Throw {@link PlatformError} with code VALIDATION_FAILED when validation fails. */
export function assertValidManifest(input: unknown): AppManifest {
  const result = validateManifest(input);
  if (result.ok && result.manifest) return result.manifest;
  throw new PlatformError('VALIDATION_FAILED', 'Manifest validation failed', {
    details: {
      issues: result.diagnostics.map((d) => ({ path: d.path, message: d.message })),
    },
  });
}
