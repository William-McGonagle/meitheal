import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformError, digestJson, isValidVersion, type Digest } from '@meitheal/contracts';
import {
  PRIVATE_FILE_MODE,
  atomicWriteFile,
  ensurePrivateDir,
  type WorkspacePaths,
} from '@meitheal/adapter-local';
import {
  explicitMappingsSchema,
  type ExplicitMappings,
  type RequiredMapping,
} from '@meitheal/compatibility';

/**
 * File-backed store for author-supplied explicit schema adapter mappings.
 *
 * Layout (under the workspace state dir):
 *   `.platform/adapters/<schemaId>/<fromVersion>__<toVersion>.json`
 *
 * No control-DB migrations: mappings are canonical JSON files (mode 0600) written
 * atomically. Validate-on-write via `explicitMappingsSchema`; size is bounded.
 */

export const MAX_MAPPINGS_BYTES = 64 * 1024;
const SCHEMA_ID_RE = /^[a-z][a-z0-9._-]{0,127}$/i;
const VERSION_FILE_RE = /^(.+)__(.+)\.json$/;

export interface StoredAdapterMappings {
  readonly schemaId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly mappings: ExplicitMappings;
  readonly digest: Digest;
}

export interface AdapterStore {
  put(
    schemaId: string,
    fromVersion: string,
    toVersion: string,
    mappings: ExplicitMappings,
  ): Promise<StoredAdapterMappings>;
  get(
    schemaId: string,
    fromVersion: string,
    toVersion: string,
  ): Promise<StoredAdapterMappings | undefined>;
  list(schemaId?: string): Promise<
    ReadonlyArray<{
      schemaId: string;
      fromVersion: string;
      toVersion: string;
      digest: Digest;
    }>
  >;
  /** Digest of stored mappings, or of empty `{fields:[]}` when none are stored. */
  mappingsDigest(schemaId: string, fromVersion: string, toVersion: string): Promise<Digest>;
}

function assertSchemaId(schemaId: string): void {
  if (!SCHEMA_ID_RE.test(schemaId)) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid schemaId for adapter storage');
  }
}

function assertVersion(version: string, label: string): void {
  if (!isValidVersion(version)) {
    throw new PlatformError('VALIDATION_FAILED', `Invalid ${label} (exact semver required)`);
  }
}

function adaptersRoot(paths: WorkspacePaths): string {
  return join(paths.stateDir, 'adapters');
}

function mappingPath(
  paths: WorkspacePaths,
  schemaId: string,
  fromVersion: string,
  toVersion: string,
): string {
  return join(adaptersRoot(paths), schemaId, `${fromVersion}__${toVersion}.json`);
}

function parseMappingsJson(text: string): ExplicitMappings {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new PlatformError('INTERNAL', 'Stored adapter mappings are not valid JSON');
  }
  const parsed = explicitMappingsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlatformError('INTERNAL', 'Stored adapter mappings failed schema validation');
  }
  return parsed.data;
}

export function createAdapterStore(paths: WorkspacePaths): AdapterStore {
  return {
    async put(schemaId, fromVersion, toVersion, mappings) {
      assertSchemaId(schemaId);
      assertVersion(fromVersion, 'fromVersion');
      assertVersion(toVersion, 'toVersion');
      const validated = explicitMappingsSchema.safeParse(mappings);
      if (!validated.success) {
        throw new PlatformError('VALIDATION_FAILED', 'Invalid explicit mappings', {
          details: {
            issues: validated.error.issues
              .slice(0, 20)
              .map((i) => ({ path: i.path.join('.'), message: i.message })),
          },
        });
      }
      const canonical = JSON.stringify(validated.data);
      if (Buffer.byteLength(canonical, 'utf8') > MAX_MAPPINGS_BYTES) {
        throw new PlatformError('VALIDATION_FAILED', 'Explicit mappings exceed size limit', {
          details: { maxBytes: MAX_MAPPINGS_BYTES },
        });
      }
      const dir = join(adaptersRoot(paths), schemaId);
      ensurePrivateDir(adaptersRoot(paths));
      ensurePrivateDir(dir);
      const file = mappingPath(paths, schemaId, fromVersion, toVersion);
      atomicWriteFile(file, `${canonical}\n`, PRIVATE_FILE_MODE);
      const digest = await digestJson(validated.data);
      return {
        schemaId,
        fromVersion,
        toVersion,
        mappings: validated.data,
        digest,
      };
    },

    async get(schemaId, fromVersion, toVersion) {
      assertSchemaId(schemaId);
      assertVersion(fromVersion, 'fromVersion');
      assertVersion(toVersion, 'toVersion');
      const file = mappingPath(paths, schemaId, fromVersion, toVersion);
      if (!existsSync(file)) return undefined;
      const st = statSync(file);
      if (st.size > MAX_MAPPINGS_BYTES) {
        throw new PlatformError('INTERNAL', 'Stored adapter mappings exceed size limit');
      }
      const text = readFileSync(file, 'utf8');
      const mappings = parseMappingsJson(text);
      const digest = await digestJson(mappings);
      return { schemaId, fromVersion, toVersion, mappings, digest };
    },

    async list(schemaId) {
      const root = adaptersRoot(paths);
      if (!existsSync(root)) return [];
      const schemaIds = schemaId
        ? [schemaId]
        : readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
            .sort();
      const out: Array<{
        schemaId: string;
        fromVersion: string;
        toVersion: string;
        digest: Digest;
      }> = [];
      for (const sid of schemaIds) {
        if (schemaId) assertSchemaId(sid);
        const dir = join(root, sid);
        if (!existsSync(dir)) continue;
        const files = readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .sort();
        for (const f of files) {
          const m = VERSION_FILE_RE.exec(f);
          if (!m) continue;
          const fromVersion = m[1]!;
          const toVersion = m[2]!;
          if (!isValidVersion(fromVersion) || !isValidVersion(toVersion)) continue;
          const stored = await this.get(sid, fromVersion, toVersion);
          if (!stored) continue;
          out.push({
            schemaId: sid,
            fromVersion,
            toVersion,
            digest: stored.digest,
          });
        }
      }
      return out;
    },

    async mappingsDigest(schemaId, fromVersion, toVersion) {
      const stored = await this.get(schemaId, fromVersion, toVersion);
      if (stored) return stored.digest;
      return digestJson({ fields: [] } satisfies ExplicitMappings);
    },
  };
}

/** Format required mappings for CAPABILITY_UNAVAILABLE messages (consumer field names only). */
export function formatRequiredMappings(required: readonly RequiredMapping[]): string {
  return required
    .map((r) => `${r.consumerTableId}.${r.consumerFieldId} (${r.code})`)
    .slice(0, 8)
    .join(', ');
}
