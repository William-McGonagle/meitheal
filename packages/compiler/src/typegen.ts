import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalize, type Digest } from '@meitheal/contracts';
import {
  checkGenerated,
  generateTypes,
  type AppManifest,
  type GeneratedFile,
} from '@meitheal/manifest';
import type { SchemaIR } from '@meitheal/schema';
import { GENERATED_RELATIVE_DIR } from './constants.js';
import { CompilerError, diagnostic } from './errors.js';
import { sha256File, sha256Sync } from './hash.js';
import type { ProjectLayout } from './project.js';

export interface GenerateProjectTypesOptions {
  readonly manifest: AppManifest;
  readonly schemas: readonly SchemaIR[];
  /**
   * Fold the project lockfile into the recorded inputs digest (default true).
   * Spec 07.06: generation is derived from the project's exact lock.
   */
  readonly includeLockfile?: boolean;
}

export interface GenerateProjectTypesResult {
  readonly dir: string;
  readonly files: readonly GeneratedFile[];
  readonly inputsDigest: string;
  /** Pure typegen digest before lockfile folding (when lock included). */
  readonly typegenInputsDigest: string;
  readonly lockDigest?: string;
  readonly digest: string;
}

export interface CheckProjectGeneratedResult {
  readonly ok: boolean;
  readonly stale: boolean;
  readonly reason?: string;
  readonly inputsDigest?: string;
}

/**
 * Combine pure typegen inputs digest with the project's lockfile hash.
 * Changing either the lock or the manifest/schema IR invalidates generation.
 */
export async function computeLockAwareInputsDigest(
  project: ProjectLayout,
  typegenInputsDigest: string,
): Promise<{ readonly inputsDigest: Digest; readonly lockDigest: Digest }> {
  const lockDigest = await sha256File(project.lockfilePath);
  const inputsDigest = sha256Sync(
    canonicalize({
      lockfile: project.lockfileName,
      lockDigest,
      typegenInputsDigest,
    }),
  );
  return { inputsDigest, lockDigest };
}

function rewriteInputsDigestHeader(content: string, inputsDigest: string): string {
  return content.replace(/inputsDigest:\s*sha256:[0-9a-f]{64}/, `inputsDigest: ${inputsDigest}`);
}

/**
 * Run manifest `generateTypes` and write files under `generated/platform/` (project-local).
 *
 * ## Layout
 * Generated TypeScript lives at `<project>/generated/platform/**` — stable, git-ignoreable,
 * and never scanned as app definition source by the compiler.
 *
 * ## Lock binding (07.06)
 * By default the recorded `inputsDigest` also hashes the project lockfile so regeneration
 * is required when dependency pins change, even if the manifest IR is unchanged.
 */
export async function generateProjectTypes(
  project: ProjectLayout,
  options: GenerateProjectTypesOptions,
): Promise<GenerateProjectTypesResult> {
  const result = await generateTypes({
    manifest: options.manifest,
    schemas: options.schemas,
    capabilities: options.manifest.requires,
  });

  const includeLock = options.includeLockfile !== false;
  let inputsDigest = result.inputsDigest;
  let lockDigest: string | undefined;
  let files = result.files;

  if (includeLock) {
    const combined = await computeLockAwareInputsDigest(project, result.inputsDigest);
    inputsDigest = combined.inputsDigest;
    lockDigest = combined.lockDigest;
    files = result.files.map((file) => ({
      path: file.path,
      content: rewriteInputsDigestHeader(file.content, inputsDigest),
    }));
  }

  const dir = project.generatedDir;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  for (const file of files) {
    const target = join(dir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
  }

  // Record inputs digest for stale detection without re-running generateTypes full compare
  await writeFile(join(dir, '.inputs-digest'), `${inputsDigest}\n`, 'utf8');

  const out: GenerateProjectTypesResult = {
    dir,
    files,
    inputsDigest,
    typegenInputsDigest: result.inputsDigest,
    digest: result.digest,
  };
  if (lockDigest !== undefined) {
    return { ...out, lockDigest };
  }
  return out;
}

async function readGeneratedFiles(dir: string): Promise<GeneratedFile[]> {
  const files: GeneratedFile[] = [];
  async function walk(current: string, relBase: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.inputs-digest') continue;
      const rel = relBase.length > 0 ? `${relBase}/${ent.name}` : ent.name;
      const full = join(current, ent.name);
      if (ent.isDirectory()) {
        await walk(full, rel);
      } else if (ent.isFile() && ent.name.endsWith('.ts')) {
        const content = await readFile(full, 'utf8');
        files.push({ path: rel, content });
      }
    }
  }
  await walk(dir, '');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/**
 * Detect STALE generation via inputs digest mismatch (includes project lockfile by default).
 * When stale, `compileApp` fails with a clear regenerate error.
 */
export async function checkProjectGenerated(
  project: ProjectLayout,
  options: GenerateProjectTypesOptions,
): Promise<CheckProjectGeneratedResult> {
  const expected = await generateTypes({
    manifest: options.manifest,
    schemas: options.schemas,
    capabilities: options.manifest.requires,
  });

  const includeLock = options.includeLockfile !== false;
  const expectedDigest = includeLock
    ? (await computeLockAwareInputsDigest(project, expected.inputsDigest)).inputsDigest
    : expected.inputsDigest;

  const files = await readGeneratedFiles(project.generatedDir);
  if (files.length === 0) {
    return {
      ok: false,
      stale: true,
      reason: `no generated files under ${GENERATED_RELATIVE_DIR}; run generateProjectTypes()`,
      inputsDigest: expectedDigest,
    };
  }

  const checked = checkGenerated(files, expectedDigest);
  if (!checked.ok) {
    const result: CheckProjectGeneratedResult = {
      ok: false,
      stale: true,
      inputsDigest: expectedDigest,
    };
    if (checked.reason !== undefined) {
      return { ...result, reason: checked.reason };
    }
    return {
      ...result,
      reason: 'generated types are stale; run generateProjectTypes() to regenerate',
    };
  }
  return { ok: true, stale: false, inputsDigest: expectedDigest };
}

export function staleGeneratedError(reason: string): CompilerError {
  return new CompilerError(
    'VALIDATION_FAILED',
    `generated types are stale — regenerate with generateProjectTypes(): ${reason}`,
    {
      diagnostics: [
        diagnostic('error', 'GENERATED_STALE', reason, {
          ruleId: 'GENERATED_STALE',
        }),
      ],
    },
  );
}
