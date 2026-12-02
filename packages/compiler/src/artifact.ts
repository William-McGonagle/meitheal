import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { canonicalize } from '@meitheal/contracts';
import { manifestDigest, type AppManifest } from '@meitheal/manifest';
import { schemaDigest, type SchemaIR } from '@meitheal/schema';
import { workflowDigest, type WorkflowIR } from '@meitheal/workflows';
import * as esbuild from 'esbuild';
import type { CompileResult } from './compile.js';
import { ARTIFACT_VERSION, getCompilerVersion } from './constants.js';
import { CompilerError, diagnostic } from './errors.js';
import { sha256File, sha256Sync } from './hash.js';
import { resolveInsideRoot, assertSafeRelativePath } from './paths.js';
import { computeSourceDigest, type ProjectLayout } from './project.js';

export type ArtifactFileRole = 'backend' | 'ui' | 'contract' | 'source-map' | 'lock' | 'provenance';

export interface ArtifactFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly role: ArtifactFileRole;
}

export interface ArtifactProvenance {
  readonly sourceDigest: string;
  readonly compilerVersion: string;
  readonly nodeVersion: string;
  readonly esbuildVersion: string;
  /** Present only when `sourceDateEpoch` was explicitly provided. */
  readonly sourceDateEpoch?: number;
}

export interface ArtifactJson {
  readonly artifactVersion: 1;
  readonly manifest: AppManifest;
  readonly manifestDigest: string;
  readonly files: readonly ArtifactFileEntry[];
  readonly sdk: string;
  readonly runtimeRequirements: readonly { readonly id: string; readonly minProtocol?: string }[];
  readonly dependencyLockDigest: string;
  readonly typegenInputsDigest: string;
  readonly provenance: ArtifactProvenance;
}

export interface ArtifactDescriptor {
  readonly artifactVersion: 1;
  readonly dir: string;
  readonly digest: string;
  readonly artifact: ArtifactJson;
}

export interface BuildArtifactOptions {
  readonly project: ProjectLayout;
  readonly manifest: AppManifest;
  readonly compile: CompileResult;
  readonly outDir: string;
  readonly schemas?: readonly SchemaIR[];
  /** Full workflow IRs (when extracted from defineWorkflow); written under contracts/workflows/. */
  readonly workflows?: readonly WorkflowIR[];
  readonly typegenInputsDigest?: string;
  /** When set, recorded in provenance (only explicit pin — no wall-clock timestamps otherwise). */
  readonly sourceDateEpoch?: number;
}

export interface VerifyArtifactResult {
  readonly ok: boolean;
  readonly digest: string;
  readonly errors: readonly string[];
}

async function hashLockfile(project: ProjectLayout): Promise<string> {
  return sha256File(project.lockfilePath);
}

/**
 * Build an immutable, content-addressed artifact directory + in-memory descriptor.
 * Writes via temp dir + atomic rename. Refuses to overwrite a different digest.
 */
export async function buildArtifact(options: BuildArtifactOptions): Promise<ArtifactDescriptor> {
  const { project, manifest, compile, outDir } = options;
  const outResolved = resolve(outDir);

  const dig = await manifestDigest(manifest);
  const sourceDigest = await computeSourceDigest(project);
  const dependencyLockDigest = await hashLockfile(project);
  const typegenInputsDigest = options.typegenInputsDigest ?? `sha256:${'0'.repeat(64)}`;

  // Touch schema/workflow digests so mismatched IR still fails closed if callers pass partial objects.
  if (options.schemas) {
    for (const ir of options.schemas) {
      await schemaDigest(ir);
    }
  }
  if (options.workflows) {
    for (const ir of options.workflows) {
      await workflowDigest(ir);
    }
  }

  const staging = await mkdtemp(join(tmpdir(), 'platform-artifact-'));
  const fileEntries: ArtifactFileEntry[] = [];

  const addFile = (
    relPath: string,
    content: string | Uint8Array,
    role: ArtifactFileEntry['role'],
  ): void => {
    assertSafeRelativePath(relPath, 'artifact file');
    const abs = join(staging, ...relPath.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    writeFileSync(abs, buf);
    const sha = sha256Sync(buf);
    fileEntries.push({ path: relPath, sha256: sha, size: buf.byteLength, role });
  };

  try {
    addFile('backend.js', compile.backend.text, 'backend');
    if (compile.backend.mapText !== undefined) {
      addFile('backend.js.map', compile.backend.mapText, 'source-map');
    }
    if (compile.ui !== undefined) {
      addFile('ui.js', compile.ui.text, 'ui');
      if (compile.ui.mapText !== undefined) {
        addFile('ui.js.map', compile.ui.mapText, 'source-map');
      }
      if (compile.uiHtml !== undefined) {
        addFile('ui/index.html', compile.uiHtml, 'ui');
      }
    }

    for (const fn of manifest.provides.functions) {
      addFile(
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
    for (const ev of manifest.provides.events) {
      addFile(
        `contracts/events/${ev.id}@${ev.version}.json`,
        canonicalize({
          id: ev.id,
          version: ev.version,
          payloadSchema: ev.payloadSchema,
          payloadDigest: ev.payloadDigest,
        }),
        'contract',
      );
    }
    // Full SchemaIR (not digest stubs) so install/apply can publish+deploy from the artifact.
    for (const ir of options.schemas ?? []) {
      addFile(`contracts/schemas/${ir.id}@${ir.version}.json`, canonicalize(ir), 'contract');
    }
    // Full WorkflowIR so install/activate can register durable definitions (Phase 16 / 12 gap).
    for (const ir of options.workflows ?? []) {
      addFile(`contracts/workflows/${ir.id}@${ir.version}.json`, canonicalize(ir), 'contract');
    }
    addFile(
      'contracts/typegen-inputs-digest.json',
      canonicalize({ typegenInputsDigest }),
      'contract',
    );

    const lockContent = readFileSync(project.lockfilePath);
    addFile(`lock/${project.lockfileName}`, lockContent, 'lock');

    const provenance: ArtifactProvenance = {
      sourceDigest,
      compilerVersion: getCompilerVersion(),
      nodeVersion: process.versions.node,
      esbuildVersion: esbuild.version,
      ...(options.sourceDateEpoch !== undefined
        ? { sourceDateEpoch: options.sourceDateEpoch }
        : {}),
    };
    addFile('provenance.json', canonicalize(provenance), 'provenance');

    fileEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const artifactJson: ArtifactJson = {
      artifactVersion: ARTIFACT_VERSION,
      manifest,
      manifestDigest: dig,
      files: fileEntries,
      sdk: manifest.sdk,
      runtimeRequirements: manifest.requires.map((r) =>
        r.minProtocol !== undefined ? { id: r.id, minProtocol: r.minProtocol } : { id: r.id },
      ),
      dependencyLockDigest,
      typegenInputsDigest,
      provenance,
    };

    const artifactCanonical = canonicalize(artifactJson);
    const digest = sha256Sync(artifactCanonical);
    writeFileSync(join(staging, 'artifact.json'), artifactCanonical, 'utf8');

    const existingPath = join(outResolved, 'artifact.json');
    if (existsSync(existingPath)) {
      try {
        const existing = JSON.parse(readFileSync(existingPath, 'utf8')) as unknown;
        const existingDigest = sha256Sync(canonicalize(existing));
        if (existingDigest !== digest) {
          throw new CompilerError(
            'CONFLICT',
            'refusing to overwrite artifact with a different digest (immutability)',
            {
              diagnostics: [
                diagnostic(
                  'error',
                  'ARTIFACT_IMMUTABLE',
                  `existing=${existingDigest} new=${digest}`,
                ),
              ],
              details: { existingDigest, newDigest: digest },
            },
          );
        }
      } catch (err) {
        if (err instanceof CompilerError) throw err;
        throw new CompilerError(
          'CONFLICT',
          'existing artifact.json is unreadable; refusing overwrite',
          { cause: err },
        );
      }
    }

    mkdirSync(dirname(outResolved), { recursive: true });
    if (existsSync(outResolved)) {
      rmSync(outResolved, { recursive: true, force: true });
    }
    renameSync(staging, outResolved);

    return {
      artifactVersion: ARTIFACT_VERSION,
      dir: outResolved,
      digest,
      artifact: artifactJson,
    };
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Re-hash every declared file; reject extras, missing/modified files, traversal, symlinks.
 */
export async function verifyArtifact(dir: string): Promise<VerifyArtifactResult> {
  const errors: string[] = [];
  const root = resolve(dir);
  const artifactPath = join(root, 'artifact.json');
  if (!existsSync(artifactPath)) {
    return { ok: false, digest: '', errors: ['artifact.json missing'] };
  }

  let st;
  try {
    st = lstatSync(artifactPath);
  } catch {
    return { ok: false, digest: '', errors: ['cannot stat artifact.json'] };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, digest: '', errors: ['artifact.json must not be a symlink'] };
  }

  const raw = readFileSync(artifactPath, 'utf8');
  let artifact: ArtifactJson;
  try {
    artifact = JSON.parse(raw) as ArtifactJson;
  } catch {
    return { ok: false, digest: '', errors: ['artifact.json is not valid JSON'] };
  }

  if (artifact.artifactVersion !== 1) {
    errors.push(`unsupported artifactVersion ${String(artifact.artifactVersion)}`);
  }

  const digest = sha256Sync(canonicalize(artifact));
  const declared = new Set(artifact.files.map((f) => f.path));

  for (const file of artifact.files) {
    try {
      assertSafeRelativePath(file.path, 'artifact file');
    } catch {
      errors.push(`unsafe path in manifest: ${file.path}`);
      continue;
    }
    const abs = join(root, ...file.path.split('/'));
    const rel = relative(root, abs);
    if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
      errors.push(`path traversal: ${file.path}`);
      continue;
    }
    if (!existsSync(abs)) {
      errors.push(`missing file: ${file.path}`);
      continue;
    }
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      errors.push(`symlink not allowed: ${file.path}`);
      continue;
    }
    if (!lst.isFile()) {
      errors.push(`not a regular file: ${file.path}`);
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.byteLength !== file.size) {
      errors.push(`size mismatch: ${file.path}`);
    }
    const hash = sha256Sync(buf);
    if (hash !== file.sha256) {
      errors.push(`hash mismatch: ${file.path}`);
    }
  }

  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        errors.push(`symlink not allowed: ${relative(root, full)}`);
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(root, full).split(sep).join('/');
      if (rel === 'artifact.json') continue;
      // Written by the content-addressed store (`storeArtifactTree`) at the artifact root only; it is
      // not part of the build output, so a stored (installed) artifact must still verify before spawn.
      if (rel === '.artifact') continue;
      if (!declared.has(rel)) {
        errors.push(`extra file: ${rel}`);
      }
    }
  };
  walk(root);

  return { ok: errors.length === 0, digest, errors };
}

/** @internal */
export function resolveArtifactPath(root: string, rel: string): string {
  return resolveInsideRoot(root, rel, { label: 'artifact' });
}
