import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import type { AppManifest } from '@meitheal/manifest';
import type { SchemaIR } from '@meitheal/schema';
import type { WorkflowIR } from '@meitheal/workflows';
import {
  DEFAULT_EXTRACT_TIMEOUT_MS,
  MAX_EXTRACT_OUTPUT_BYTES,
  MAX_EXTRACT_RESULT_BYTES,
  NODE_PERMISSION_SUPPORTED,
} from './constants.js';
import { CompilerError, diagnostic, type CompilerDiagnostic } from './errors.js';
import { loadApiRoutes } from './api-routes.js';
import { loadDiscoveredDefinitions } from './discover-defs.js';
import { loadAndMergeFileRoutes } from './file-routes.js';
import { mergeDiscoveredIntoManifest } from './merge-discovered.js';
import type { ProjectLayout } from './project.js';
import { assertTrustValid, type TrustApproval } from './trust.js';

export interface ExtractManifestOptions {
  /**
   * Explicit branded trust approval from {@link approveTrust}.
   * A boolean `true` is intentionally insufficient.
   */
  readonly trusted: TrustApproval;
  readonly timeoutMs?: number;
  /** When true (default), attempt Node `--permission` confinement. */
  readonly useNodePermission?: boolean;
}

export interface ExtractManifestResult {
  readonly manifest: AppManifest;
  /** Canonical schema IRs extracted alongside the manifest (for typegen / artifacts). */
  readonly schemas: readonly SchemaIR[];
  /** Canonical workflow IRs when authors supplied full defineWorkflow definitions. */
  readonly workflows: readonly WorkflowIR[];
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly usedNodePermission: boolean;
  readonly childPid: number | undefined;
}

export interface NodePermissionInfo {
  readonly supported: boolean;
  readonly notes: string;
}

/**
 * Documented capability of Node's permission model for extraction.
 * Network is NOT denied by `--permission` on Node 24; child_process and FS are.
 */
export function getNodePermissionInfo(): NodePermissionInfo {
  return {
    supported: NODE_PERMISSION_SUPPORTED,
    notes:
      'Node 24 `--permission` denies child_process and FS outside allowlists by default. ' +
      'There is no network deny flag; extraction still uses a clean env, timeout, and ' +
      'output-size limits. Never a security certification for malicious code.',
  };
}

function cleanExtractorEnv(): NodeJS.ProcessEnv {
  // PATH-less minimal env — no inherited secrets.
  return {
    LANG: 'C',
    TZ: 'UTC',
  };
}

async function bundleAppForExtraction(project: ProjectLayout, outfile: string): Promise<void> {
  const result = await esbuild.build({
    absWorkingDir: project.rootDir,
    entryPoints: [project.appEntry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile,
    write: true,
    logLevel: 'silent',
    legalComments: 'none',
    sourcemap: false,
    // Keep platform packages external so AppDefinition brand matches child imports.
    external: [
      '@meitheal/manifest',
      '@meitheal/schema',
      '@meitheal/contracts',
      '@meitheal/policy',
      '@meitheal/sdk',
      '@meitheal/ui',
      '@meitheal/workflows',
      '@meitheal/query',
      '@meitheal/ui-protocol',
      'zod',
    ],
    banner: {
      js: '// @meitheal/compiler extract bundle — do not execute outside extractManifest\n',
    },
  });
  if (result.errors.length > 0) {
    throw new CompilerError('VALIDATION_FAILED', 'failed to bundle app.ts for extraction', {
      diagnostics: result.errors.map((e) =>
        diagnostic('error', 'EXTRACT_BUNDLE_FAILED', e.text, {
          ...(e.location?.file !== undefined ? { file: e.location.file } : {}),
          ...(e.location?.line !== undefined ? { line: e.location.line } : {}),
          ...(e.location?.column !== undefined ? { column: e.location.column } : {}),
        }),
      ),
    });
  }
}

function resolveExtractChildEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const js = join(here, 'extract-child.js');
  if (existsSync(js)) return js;
  const ts = join(here, 'extract-child.ts');
  if (existsSync(ts)) return ts;
  throw new CompilerError('INTERNAL', 'extract-child entry not found next to extract module');
}

async function bundleExtractChild(outfile: string): Promise<void> {
  const entry = resolveExtractChildEntry();
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile,
    write: true,
    logLevel: 'silent',
    legalComments: 'none',
    packages: 'external',
    banner: {
      js: '// @meitheal/compiler extract-child — trusted side only\n',
    },
  });
  if (result.errors.length > 0) {
    throw new CompilerError('INTERNAL', 'failed to bundle extract-child', {
      diagnostics: result.errors.map((e) =>
        diagnostic('error', 'EXTRACT_CHILD_BUNDLE_FAILED', e.text),
      ),
    });
  }
}

/**
 * Extract a validated AppManifest by executing app.ts in a separate child process.
 * Refuses without a valid {@link TrustApproval}. Never runs package-manager lifecycle scripts.
 */
export async function extractManifest(
  project: ProjectLayout,
  options: ExtractManifestOptions,
): Promise<ExtractManifestResult> {
  await assertTrustValid(project, options.trusted);

  const timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
  const usePerm = options.useNodePermission !== false && NODE_PERMISSION_SUPPORTED;

  // Keep workdir inside the project so `--permission` FS allowlists stay tight
  // (system temp on macOS lives under /var/folders and would require broad /var reads).
  await mkdir(join(project.rootDir, '.platform'), { recursive: true });
  const workDir = await mkdtemp(join(project.rootDir, '.platform', 'extract-'));
  const bundlePath = join(workDir, 'app.bundle.mjs');
  const childScript = join(workDir, 'extract-child.mjs');
  const resultPath = join(workDir, 'result.json');

  try {
    await bundleAppForExtraction(project, bundlePath);
    await bundleExtractChild(childScript);
    await writeFile(resultPath, '', 'utf8');

    const compilerRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const workspaceRoot = join(compilerRoot, '..', '..');
    const nodePathParts = [
      join(project.rootDir, 'node_modules'),
      join(compilerRoot, 'node_modules'),
      join(workspaceRoot, 'node_modules'),
    ];

    const permissionArgs = usePerm
      ? [
          '--permission',
          `--allow-fs-read=${project.rootDir}`,
          `--allow-fs-read=${compilerRoot}`,
          `--allow-fs-read=${workspaceRoot}`,
          `--allow-fs-read=${process.execPath}`,
          `--allow-fs-write=${resultPath}`,
          '--disallow-code-generation-from-strings',
        ]
      : [];

    const args = [...permissionArgs, childScript, bundlePath, resultPath];

    const { stdout, stderr, code, pid } = await spawnCapture({
      execPath: process.execPath,
      args,
      cwd: project.rootDir,
      env: {
        ...cleanExtractorEnv(),
        NODE_PATH: nodePathParts.join(':'),
      },
      timeoutMs,
      maxOutputBytes: MAX_EXTRACT_OUTPUT_BYTES,
    });

    if (code !== 0) {
      let detail = stderr.slice(0, 2000) || stdout.slice(0, 2000);
      try {
        const raw = await readFile(resultPath, 'utf8');
        if (raw.length > 0) {
          const parsed = JSON.parse(raw) as { error?: string };
          if (typeof parsed.error === 'string') detail = parsed.error;
        }
      } catch {
        // ignore
      }
      throw new CompilerError('INTERNAL', `manifest extraction child failed: ${detail}`, {
        diagnostics: [diagnostic('error', 'EXTRACT_CHILD_FAILED', detail)],
      });
    }

    const resultStat = await readFile(resultPath);
    if (resultStat.byteLength > MAX_EXTRACT_RESULT_BYTES) {
      throw new CompilerError('RESOURCE_EXHAUSTED', 'extraction result exceeds size limit', {
        diagnostics: [diagnostic('error', 'EXTRACT_RESULT_TOO_LARGE', 'result.json too large')],
      });
    }
    const resultText = resultStat.toString('utf8').trim();
    if (resultText.length === 0) {
      throw new CompilerError('INTERNAL', 'manifest extraction produced empty result', {
        diagnostics: [diagnostic('error', 'EXTRACT_EMPTY_RESULT', 'result.json empty')],
      });
    }
    let parsed: {
      ok?: boolean;
      manifest?: AppManifest;
      schemas?: SchemaIR[];
      workflows?: WorkflowIR[];
      diagnostics?: CompilerDiagnostic[];
      error?: string;
    };
    try {
      parsed = JSON.parse(resultText) as typeof parsed;
    } catch (err) {
      throw new CompilerError('INTERNAL', 'manifest extraction returned invalid JSON', {
        diagnostics: [diagnostic('error', 'EXTRACT_BAD_JSON', 'result.json not valid JSON')],
        cause: err,
      });
    }
    if (parsed.ok !== true || parsed.manifest === undefined) {
      throw new CompilerError(
        'INTERNAL',
        `manifest extraction failed: ${parsed.error ?? 'invalid result'}`,
        {
          diagnostics: [
            diagnostic('error', 'EXTRACT_FAILED', parsed.error ?? 'invalid extractor result'),
          ],
        },
      );
    }

    const baseManifest = parsed.manifest;
    const mergedRoutes = await loadAndMergeFileRoutes(
      project,
      baseManifest.views ?? [],
      baseManifest.provides.extensions ?? [],
    );
    const hasFileUi = mergedRoutes.pageMetas.length > 0 || mergedRoutes.slotMetas.length > 0;
    const routedManifest: AppManifest = {
      ...baseManifest,
      ...(mergedRoutes.views.length > 0 ? { views: mergedRoutes.views } : {}),
      entryPoints: {
        ...baseManifest.entryPoints,
        // Synthetic marker so validateManifest accepts react-guest views; compile regenerates the SPA.
        // Must match ENTRY_FILE_PATTERN (no leading '.'). Compile regenerates the real SPA.
        ...(hasFileUi ? { ui: baseManifest.entryPoints.ui ?? 'guest-entry.tsx' } : {}),
      },
      provides: {
        ...baseManifest.provides,
        ...(mergedRoutes.extensions.length > 0
          ? { extensions: mergedRoutes.extensions }
          : baseManifest.provides.extensions !== undefined
            ? { extensions: baseManifest.provides.extensions }
            : {}),
      },
    };

    // ADR-0013: auto-discovered schemas/functions/interfaces/events/workflows + api/ routes.
    // Loaded in-process like file routes — only reachable after trust approval above.
    const defs = await loadDiscoveredDefinitions(project);
    const apiRoutes = await loadApiRoutes(project);
    const discovered = await mergeDiscoveredIntoManifest(
      routedManifest,
      parsed.schemas ?? [],
      parsed.workflows ?? [],
      defs,
      apiRoutes,
    );

    return {
      manifest: discovered.manifest,
      schemas: discovered.schemas,
      workflows: discovered.workflows,
      diagnostics: [
        ...(parsed.diagnostics ?? []),
        ...mergedRoutes.diagnostics,
        ...discovered.diagnostics,
      ],
      usedNodePermission: usePerm,
      childPid: pid,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface SpawnCaptureResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly pid: number | undefined;
}

function spawnCapture(opts: {
  readonly execPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}): Promise<SpawnCaptureResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(opts.execPath, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Never invoke npm/pnpm; never shell out.
      shell: false,
    });

    let stdout: Uint8Array = new Uint8Array(0);
    let stderr: Uint8Array = new Uint8Array(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(
        new CompilerError(
          'DEADLINE_EXCEEDED',
          `manifest extraction timed out after ${opts.timeoutMs}ms`,
          {
            diagnostics: [
              diagnostic(
                'error',
                'EXTRACT_TIMEOUT',
                `child exceeded timeout of ${opts.timeoutMs}ms`,
              ),
            ],
          },
        ),
      );
    }, opts.timeoutMs);

    const append = (current: Uint8Array, chunk: Uint8Array): Uint8Array => {
      const next = new Uint8Array(current.byteLength + chunk.byteLength);
      next.set(current, 0);
      next.set(chunk, current.byteLength);
      if (next.byteLength > opts.maxOutputBytes) {
        return next.subarray(0, opts.maxOutputBytes);
      }
      return next;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, new Uint8Array(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, new Uint8Array(chunk));
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new CompilerError('INTERNAL', `failed to spawn extractor: ${err.message}`, {
          cause: err,
        }),
      );
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.from(stdout).toString('utf8'),
        stderr: Buffer.from(stderr).toString('utf8'),
        code,
        pid: child.pid,
      });
    });
  });
}

/** Ensure work directories exist (test helper surface). */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}
