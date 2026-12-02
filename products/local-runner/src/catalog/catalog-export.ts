/**
 * Authorized catalog / types export (Phase 14.04 / 15.03).
 * Filters by actual grants for the caller; excludes secrets; stores a generation fingerprint.
 * Enrichment + AGENTS.md rendering live in `./lib` (formerly `@meitheal/catalog`).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, canonicalize, SUPPORTED_PROTOCOL_VERSIONS } from '@meitheal/contracts';
import {
  createAppRegistry,
  getUser,
  listGrants,
  listSchemaVersions,
  listSchemas,
} from '@meitheal/adapter-sqlite';
import { createTrustedCaller, evaluate, type Operation } from '@meitheal/policy';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { SDK_VERSION } from '@meitheal/sdk';
import { RUNNER_VERSION, ACCEPTED_SDK_RANGE } from '../runtime/runtime-info.js';
import {
  AUTHORIZED_CATALOG_JSON_SCHEMA,
  enrichCatalogEntries,
  renderAgentsMd,
  renderCursorPlatformRule,
  type CatalogEventEntry,
  type CatalogFunctionEntry,
  type CatalogSchemaEntry,
  type CatalogUiSlotEntry,
} from './lib/index.js';

export interface CatalogExportSubject {
  /** User id when exporting for a persona; omit for owner/full workspace catalog (CLI default). */
  readonly userId?: string;
  readonly roleIds?: readonly string[];
}

export interface CatalogExportOptions {
  readonly controlDb: DatabaseSync;
  readonly paths: WorkspacePaths;
  readonly outDir: string;
  readonly subject?: CatalogExportSubject;
  readonly now?: Date;
  /** When true, also write `.cursor/rules/platform.mdc` (optional agent rule). */
  readonly writeCursorRules?: boolean;
}

export interface CatalogExportResult {
  readonly outDir: string;
  readonly fingerprint: string;
  readonly files: readonly string[];
  readonly filtered: boolean;
}

function sha256Canonical(value: unknown): string {
  const hash = createHash('sha256');
  hash.update(canonicalize(value));
  return `sha256:${hash.digest('hex')}`;
}

interface Persona {
  readonly userId?: string;
  readonly roles: readonly string[];
}

/**
 * Roles come from the stored user, never from the caller; `roleIds` can only narrow them.
 * A role-only persona (no user) previews what holders of those roles see.
 */
function resolvePersona(db: DatabaseSync, subject: CatalogExportSubject): Persona {
  const requested = subject.roleIds?.filter((r) => r.length > 0);
  if (subject.userId === undefined) return { roles: requested ?? [] };
  const user = getUser(db, subject.userId);
  if (!user || user.disabledAt !== null) {
    throw new PlatformError('NOT_FOUND', `No active user "${subject.userId}"`);
  }
  const roles = requested ? user.roles.filter((r) => requested.includes(r)) : user.roles;
  return { userId: user.id, roles };
}

function personaCan(
  db: DatabaseSync,
  persona: Persona,
  now: Date,
): (resource: string, operation: Operation) => boolean {
  const caller = createTrustedCaller({
    ...(persona.userId !== undefined ? { userId: persona.userId as never } : {}),
    roleNames: [...persona.roles],
  });
  const grants = listGrants(db);
  return (resource, operation) =>
    evaluate({ caller, request: { resource, operation }, grants, now: now.toISOString() }).allow;
}

/**
 * Write generated schemas / functions / UI slots / events / grants / runtime capabilities /
 * agent documentation under outDir. Never includes secret values or private source.
 */
export async function exportAuthorizedCatalog(
  options: CatalogExportOptions,
): Promise<CatalogExportResult> {
  const now = options.now ?? new Date();
  const db = options.controlDb;
  const filtered =
    options.subject?.userId !== undefined || (options.subject?.roleIds?.length ?? 0) > 0;

  let grants = listGrants(db).filter((g) => g.revokedAt === null);
  let can: (resource: string, operation: Operation) => boolean = () => true;
  if (filtered && options.subject) {
    const persona = resolvePersona(db, options.subject);
    can = personaCan(db, persona, now);
    const roles = new Set(persona.roles);
    grants = grants.filter(
      (g) =>
        (g.subject.kind === 'role' && roles.has(g.subject.id)) ||
        (persona.userId !== undefined &&
          g.subject.kind === 'user' &&
          g.subject.id === persona.userId),
    );
  }

  const registry = createAppRegistry(db);
  const active = registry.getActiveRelease();
  const capabilityEntries: Array<{
    id: string;
    version: string;
    status: string;
    reason?: string;
  }> = [
    { id: 'identity.local', version: '1.0.0', status: 'available' },
    { id: 'databases', version: '1.0.0', status: 'available' },
    { id: 'schemas', version: '1.0.0', status: 'available' },
    { id: 'apps', version: '1.0.0', status: 'available' },
    { id: 'functions', version: '1.0.0', status: 'available' },
    { id: 'ui', version: '1.0.0', status: 'available' },
    { id: 'events', version: '1.0.0', status: 'available' },
    { id: 'data', version: '1.0.0', status: 'available' },
    { id: 'workspace.export', version: '1.0.0', status: 'available' },
    {
      id: 'cloud.bridge',
      version: '1.0.0',
      status: 'unavailable',
      reason: 'No hosted platform (ADR-0004 / ADR-0009); local disk bundles only',
    },
  ];

  const schemasRaw: CatalogSchemaEntry[] = [];
  for (const id of can('workspace/schemas', 'read') ? listSchemas(db) : []) {
    for (const v of listSchemaVersions(db, id)) {
      schemasRaw.push({
        id: v.schemaId,
        version: v.version,
        digest: v.digest,
        status: v.status,
        definition: v.definition,
      });
    }
  }

  const functionsRaw: CatalogFunctionEntry[] = [];
  const uiSlotsRaw: CatalogUiSlotEntry[] = [];
  const eventsRaw: CatalogEventEntry[] = [];
  const apps: Array<Record<string, unknown>> = [];

  if (active) {
    for (const pin of active.apps) {
      apps.push({
        appId: pin.appId,
        version: pin.version,
        artifactDigest: pin.artifactDigest,
        status: pin.status,
      });
      const published = registry.getVersion(pin.appId, pin.version);
      const manifest = published?.manifest;
      if (manifest) {
        for (const fn of manifest.provides.functions) {
          if (!can('workspace/functions', 'read') && !can(`function/${fn.id}`, 'invoke')) {
            continue;
          }
          functionsRaw.push({
            id: fn.id,
            version: fn.version,
            appId: pin.appId,
            inputDigest: fn.inputDigest,
            outputDigest: fn.outputDigest,
            inputSchema: fn.inputSchema as Record<string, unknown>,
            outputSchema: fn.outputSchema as Record<string, unknown>,
            errors: fn.errors ? [...fn.errors] : undefined,
            requires: fn.requires ? [...fn.requires] : undefined,
          });
        }
        if (can('workspace/interfaces', 'read')) {
          for (const ext of manifest.provides.extensions ?? []) {
            uiSlotsRaw.push({
              extensionId: ext.id,
              appId: pin.appId,
            });
          }
        }
        if (can('workspace/events', 'read')) {
          for (const ev of manifest.provides.events ?? []) {
            eventsRaw.push({ id: ev.id, version: ev.version, appId: pin.appId });
          }
        }
      }
    }
  }

  const enriched = enrichCatalogEntries({
    schemas: schemasRaw,
    functions: functionsRaw,
    uiSlots: uiSlotsRaw,
    events: eventsRaw,
  });

  const grantsPublic = grants.map((g) => ({
    id: g.id,
    subjectKind: g.subject.kind,
    subjectId: g.subject.id,
    resource: g.resource,
    operations: g.operations,
    fields: g.fields,
  }));

  const payload = {
    kind: 'platform.authorized-catalog' as const,
    formatVersion: 1 as const,
    generatedAt: now.toISOString(),
    filtered,
    subject: options.subject ?? null,
    runtime: {
      runner: RUNNER_VERSION,
      sdk: SDK_VERSION,
      acceptedSdkRange: ACCEPTED_SDK_RANGE,
      protocol: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: capabilityEntries,
    },
    schemas: enriched.schemas,
    functions: enriched.functions,
    uiSlots: enriched.uiSlots,
    events: enriched.events,
    apps,
    grants: grantsPublic,
    activeReleaseId: active?.releaseId ?? null,
  };

  const fingerprint = sha256Canonical(payload);
  const outDir = options.outDir;
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const files: string[] = [];
  const write = (name: string, value: unknown): void => {
    const abs = join(outDir, name);
    writeFileSync(abs, `${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
    });
    files.push(name);
  };

  write('catalog.json', { ...payload, fingerprint });
  write('catalog.schema.json', AUTHORIZED_CATALOG_JSON_SCHEMA);
  write('schemas.json', enriched.schemas);
  write('functions.json', enriched.functions);
  write('ui-slots.json', enriched.uiSlots);
  write('events.json', enriched.events);
  write('grants.json', grantsPublic);
  write('runtime-capabilities.json', payload.runtime);
  const agentsDoc = {
    schemas: enriched.schemas,
    functions: enriched.functions,
    uiSlots: enriched.uiSlots,
    events: enriched.events,
    apps,
    grants: grantsPublic,
    runtime: payload.runtime,
    fingerprint,
    filtered,
    generatedAt: now.toISOString(),
  };
  write(
    'AGENTS.md',
    renderAgentsMd(agentsDoc, {
      mode: 'workspace',
      fingerprint,
      generatedAt: now.toISOString(),
      filtered,
    }),
  );

  if (options.writeCursorRules === true) {
    // Flat path inside the export dir (portable). App scaffolds write `.cursor/rules/platform.mdc`
    // into the project tree; catalog exports avoid nested `.cursor/` which some hosts block.
    const ruleRel = 'platform.cursor-rules.mdc';
    write(
      ruleRel,
      renderCursorPlatformRule({
        runtime: payload.runtime,
        functions: enriched.functions,
        schemas: enriched.schemas,
        fingerprint,
      }),
    );
  }

  write('.fingerprint', fingerprint);

  return { outDir, fingerprint, files, filtered };
}

/** Ensure subject filtering never receives secret material in the export path. */
export function assertNoSecretsInCatalog(catalogJson: unknown): void {
  const text = JSON.stringify(catalogJson);
  const banned = [/password/i, /token_hash/i, /admin\.key/i, /"secret"\s*:/i];
  for (const re of banned) {
    if (re.test(text)) {
      throw new PlatformError('INTERNAL', 'Catalog export attempted to include secret-like fields');
    }
  }
}
