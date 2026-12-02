/**
 * Build a verifyArtifact-valid artifact directory without a full project compile.
 * Schema IR is written so apply can publish+deploy from the artifact.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalize, type Digest } from '@meitheal/contracts';
import { manifestDigest, type AppManifest, type ManifestGrantRequest } from '@meitheal/manifest';
import { schemaDigest, type SchemaIR } from '@meitheal/schema';

function sha256Sync(data: string | Uint8Array): Digest {
  const h = createHash('sha256');
  h.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  return `sha256:${h.digest('hex')}` as Digest;
}

export interface FixtureArtifactOptions {
  outDir: string;
  manifest: AppManifest;
  schemas?: readonly SchemaIR[];
  backendSource?: string;
}

export interface FixtureArtifactResult {
  dir: string;
  /** Compiler-style digest (hash of canonical artifact.json). */
  verifyDigest: Digest;
  manifest: AppManifest;
}

export async function writeFixtureArtifact(
  options: FixtureArtifactOptions,
): Promise<FixtureArtifactResult> {
  const backend = options.backendSource ?? 'export default {};\n';
  const schemas = options.schemas ?? [];
  const mDigest = await manifestDigest(options.manifest);

  const files: Array<{ path: string; sha256: string; size: number; role: string }> = [];
  const add = (rel: string, content: string, role: string): void => {
    const abs = join(options.outDir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    const buf = Buffer.from(content, 'utf8');
    files.push({
      path: rel,
      sha256: sha256Sync(buf),
      size: buf.byteLength,
      role,
    });
  };

  add('backend.js', backend, 'backend');
  for (const ir of schemas) {
    add(`contracts/schemas/${ir.id}@${ir.version}.json`, canonicalize(ir), 'contract');
  }
  for (const fn of options.manifest.provides.functions) {
    add(
      `contracts/functions/${fn.id}@${fn.version}.json`,
      canonicalize({
        id: fn.id,
        version: fn.version,
        inputSchema: fn.inputSchema,
        inputDigest: fn.inputDigest,
        outputSchema: fn.outputSchema,
        outputDigest: fn.outputDigest,
        errors: fn.errors,
      }),
      'contract',
    );
  }
  add(
    'contracts/typegen-inputs-digest.json',
    canonicalize({ typegenInputsDigest: `sha256:${'0'.repeat(64)}` }),
    'contract',
  );
  add('lock/pnpm-lock.yaml', "lockfileVersion: '9.0'\n", 'lock');
  add(
    'provenance.json',
    canonicalize({
      sourceDigest: `sha256:${'a'.repeat(64)}`,
      compilerVersion: '0.0.0-test',
      nodeVersion: process.versions.node,
      esbuildVersion: '0.0.0',
      sourceDateEpoch: 1,
    }),
    'provenance',
  );

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const artifactJson = {
    artifactVersion: 1 as const,
    manifest: options.manifest,
    manifestDigest: mDigest,
    files,
    sdk: options.manifest.sdk,
    runtimeRequirements: options.manifest.requires.map((r) =>
      r.minProtocol !== undefined ? { id: r.id, minProtocol: r.minProtocol } : { id: r.id },
    ),
    dependencyLockDigest: sha256Sync("lockfileVersion: '9.0'\n"),
    typegenInputsDigest: `sha256:${'0'.repeat(64)}`,
    provenance: {
      sourceDigest: `sha256:${'a'.repeat(64)}`,
      compilerVersion: '0.0.0-test',
      nodeVersion: process.versions.node,
      esbuildVersion: '0.0.0',
      sourceDateEpoch: 1,
    },
  };
  const canonical = canonicalize(artifactJson);
  const verifyDigest = sha256Sync(canonical);
  writeFileSync(join(options.outDir, 'artifact.json'), canonical);

  return { dir: options.outDir, verifyDigest, manifest: options.manifest };
}

const EMPTY_DIGEST = `sha256:${'1'.repeat(64)}`;

export async function buildAppManifest(input: {
  id: string;
  version: string;
  schema?: SchemaIR;
  grants: ManifestGrantRequest[];
  functionId?: string;
  dependsOnFunctions?: Array<{ id: string; range: string }>;
  dependsOnApps?: Array<{ id: string; range: string }>;
  configuration?: AppManifest['configuration'];
  requires?: AppManifest['requires'];
}): Promise<{ manifest: AppManifest; schemas: SchemaIR[] }> {
  const schemas: SchemaIR[] = input.schema ? [input.schema] : [];
  const schemaProvides = [];
  for (const s of schemas) {
    schemaProvides.push({ id: s.id, version: s.version, digest: await schemaDigest(s) });
  }
  const fnId = input.functionId ?? `${input.id}.ping`;
  const manifest: AppManifest = {
    manifestVersion: 1,
    id: input.id,
    name: input.id,
    version: input.version,
    sdk: '^0.0.0',
    requires: input.requires ?? [{ id: 'db' }, { id: 'auth' }],
    provides: {
      functions: [
        {
          id: fnId,
          version: '1.0.0',
          inputSchema: { type: 'object', properties: {} },
          inputDigest: EMPTY_DIGEST,
          outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          outputDigest: EMPTY_DIGEST,
          errors: [],
          grants: input.grants,
          requires: [{ id: 'db' }],
        },
      ],
      events: [],
      interfaces: [],
      schemas: schemaProvides,
      workflows: [],
    },
    dependencies: {
      apps: (input.dependsOnApps ?? []).map((d) => ({ ...d, optional: false as const })),
      schemas: [],
      functions: (input.dependsOnFunctions ?? []).map((d) => ({ ...d, optional: false as const })),
      events: [],
      interfaces: [],
    },
    grants: input.grants,
    configuration: input.configuration ?? [],
    entryPoints: { backend: 'backend.js', migrations: [] },
  };
  return { manifest, schemas };
}
