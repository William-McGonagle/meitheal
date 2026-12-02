import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import type { AppManifest } from '@meitheal/manifest';
import type { SchemaIR } from '@meitheal/schema';
import { CompilerError, diagnostic, type CompilerDiagnostic } from './errors.js';
import {
  analyzeMetafilePortability,
  createPortabilityPlugin,
  scanSourcesForUnsafePatterns,
} from './portability.js';
import { discoverApiRouteFiles } from './api-routes.js';
import { writeDiscoveredBackendEntry } from './backend-entry.js';
import { discoverDefinitionFiles } from './discover-defs.js';
import { discoverFileRoutes, loadAndMergeFileRoutes, writeGuestSpaEntry } from './file-routes.js';
import type { ProjectLayout } from './project.js';
import { checkProjectGenerated, staleGeneratedError } from './typegen.js';
import { typecheckProject } from './typecheck.js';

export interface CompileOptions {
  readonly manifest: AppManifest;
  /** Schema IRs used for generated-types freshness checks. */
  readonly schemas?: readonly SchemaIR[];
  readonly outDir?: string;
  readonly sourcemap?: boolean;
  /** Skip typecheck (tests only). Default false. */
  readonly skipTypecheck?: boolean;
  /** Skip generated-types freshness check. Default false. */
  readonly skipGeneratedCheck?: boolean;
  /** Backend entry override (defaults to manifest.entryPoints.backend resolved from project). */
  readonly backendEntry?: string;
  readonly uiEntry?: string;
}

export interface CompileBundle {
  readonly path: string;
  readonly text: string;
  readonly mapText?: string;
}

export interface CompileResult {
  readonly ok: boolean;
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly backend: CompileBundle;
  readonly ui?: CompileBundle;
  /** Guest SPA shell HTML (ADR-0012) when a UI entry is compiled. */
  readonly uiHtml?: string;
  readonly metafile: esbuild.Metafile;
}

const GUEST_INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Platform guest</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./ui.js"></script>
</body>
</html>
`;

async function bundleGuestEntry(
  project: ProjectLayout,
  entry: string,
  outfile: string,
  sourcemap: boolean,
  portabilityDiagnostics: CompilerDiagnostic[],
): Promise<{ text: string; mapText?: string; metafile: esbuild.Metafile }> {
  const state = { diagnostics: portabilityDiagnostics };
  const plugin = createPortabilityPlugin(state);

  const result = await esbuild.build({
    absWorkingDir: project.rootDir,
    // Guest entry may live under a workspace overlay compile dir (outside the app tree).
    // Search the project's node_modules so `@meitheal/guest/react` and `react/jsx-runtime` resolve.
    nodePaths: [join(project.rootDir, 'node_modules')],
    entryPoints: [entry],
    bundle: true,
    outfile,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    legalComments: 'none',
    sourcemap: sourcemap ? 'external' : false,
    metafile: true,
    logLevel: 'silent',
    treeShaking: true,
    mainFields: ['module', 'browser', 'main'],
    plugins: [plugin],
    external: [],
    jsx: 'automatic',
  });

  for (const err of result.errors) {
    portabilityDiagnostics.push(
      diagnostic('error', 'ESBUILD_ERROR', err.text, {
        ...(err.location?.file !== undefined ? { file: err.location.file } : {}),
        ...(err.location?.line !== undefined ? { line: err.location.line } : {}),
        ...(err.location?.column !== undefined ? { column: err.location.column } : {}),
      }),
    );
  }

  if (!result.metafile) {
    throw new CompilerError('INTERNAL', 'esbuild metafile missing');
  }

  portabilityDiagnostics.push(...analyzeMetafilePortability(result.metafile));

  const jsOut = result.outputFiles.find((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs'));
  const mapOut = result.outputFiles.find((f) => f.path.endsWith('.map'));
  if (!jsOut) {
    throw new CompilerError('INTERNAL', 'esbuild produced no JS output', {
      diagnostics: portabilityDiagnostics,
    });
  }

  const bundle: { text: string; mapText?: string; metafile: esbuild.Metafile } = {
    text: jsOut.text,
    metafile: result.metafile,
  };
  if (mapOut !== undefined) {
    bundle.mapText = mapOut.text;
  }
  return bundle;
}

async function bundleEntry(
  project: ProjectLayout,
  entry: string,
  outfile: string,
  sourcemap: boolean,
  portabilityDiagnostics: CompilerDiagnostic[],
): Promise<{ text: string; mapText?: string; metafile: esbuild.Metafile }> {
  const state = { diagnostics: portabilityDiagnostics };
  const plugin = createPortabilityPlugin(state);

  const result = await esbuild.build({
    absWorkingDir: project.rootDir,
    entryPoints: [entry],
    bundle: true,
    outfile,
    write: false,
    format: 'esm',
    platform: 'neutral',
    conditions: ['workerd', 'worker', 'browser'],
    target: ['es2022'],
    legalComments: 'none',
    sourcemap: sourcemap ? 'external' : false,
    metafile: true,
    logLevel: 'silent',
    // Deterministic-ish: no banners with timestamps
    treeShaking: true,
    // Prefer not to inject node shims
    mainFields: ['module', 'browser', 'main'],
    plugins: [plugin],
    // Public SDK may bundle; privileged packages rejected by plugin
    external: [],
  });

  for (const err of result.errors) {
    portabilityDiagnostics.push(
      diagnostic('error', 'ESBUILD_ERROR', err.text, {
        ...(err.location?.file !== undefined ? { file: err.location.file } : {}),
        ...(err.location?.line !== undefined ? { line: err.location.line } : {}),
        ...(err.location?.column !== undefined ? { column: err.location.column } : {}),
      }),
    );
  }

  if (!result.metafile) {
    throw new CompilerError('INTERNAL', 'esbuild metafile missing');
  }

  portabilityDiagnostics.push(...analyzeMetafilePortability(result.metafile));

  const jsOut = result.outputFiles.find((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs'));
  const mapOut = result.outputFiles.find((f) => f.path.endsWith('.map'));
  if (!jsOut) {
    throw new CompilerError('INTERNAL', 'esbuild produced no JS output', {
      diagnostics: portabilityDiagnostics,
    });
  }

  const bundle: { text: string; mapText?: string; metafile: esbuild.Metafile } = {
    text: jsOut.text,
    metafile: result.metafile,
  };
  if (mapOut !== undefined) {
    bundle.mapText = mapOut.text;
  }
  return bundle;
}

/**
 * Compile a Worker-compatible backend (and optional UI) bundle with esbuild,
 * strict TypeScript checking, and portability checks.
 *
 * Portability checks are **not** security guarantees.
 */
export async function compileApp(
  project: ProjectLayout,
  options: CompileOptions,
): Promise<CompileResult> {
  const diagnostics: CompilerDiagnostic[] = [];
  const sourcemap = options.sourcemap === true;
  const outDir = options.outDir ?? join(project.rootDir, '.platform', 'build');

  if (options.skipGeneratedCheck !== true) {
    const schemas = options.schemas ?? [];
    const gen = await checkProjectGenerated(project, {
      manifest: options.manifest,
      schemas,
    });
    if (!gen.ok) {
      throw staleGeneratedError(gen.reason ?? 'inputs digest mismatch');
    }
  }

  if (options.skipTypecheck !== true) {
    const tc = typecheckProject(project);
    diagnostics.push(...tc.diagnostics);
    if (!tc.ok) {
      throw new CompilerError('VALIDATION_FAILED', 'TypeScript typecheck failed', {
        diagnostics: tc.diagnostics,
      });
    }
  }

  const backendRel = options.backendEntry ?? options.manifest.entryPoints.backend;
  let backendEntry = join(project.rootDir, backendRel);

  await mkdir(outDir, { recursive: true });
  const backendOut = join(outDir, 'backend.js');

  const fileRoutes = discoverFileRoutes(project);
  const definitionFiles = discoverDefinitionFiles(project);
  const apiRouteFiles = discoverApiRouteFiles(project);
  const hasFileUi = fileRoutes.pages.length > 0 || fileRoutes.slots.length > 0;
  let guestEntryAbs: string | undefined;

  // ADR-0013: synthesize the backend wrapper whenever anything is file-discovered, so
  // co-located function handlers and api/ routes are collected next to an optional backend.ts.
  if (hasFileUi || definitionFiles.functions.length > 0 || apiRouteFiles.length > 0) {
    const projectWrapper = join(outDir, 'backend.discovered.ts');
    await writeDiscoveredBackendEntry(project, backendRel, projectWrapper, {
      functions: definitionFiles.functions,
      apiRoutes: apiRouteFiles,
    });
    backendEntry = projectWrapper;
  }

  if (hasFileUi) {
    // Next-like pages/slots → one React guest SPA (ADR-0012).
    const merged = await loadAndMergeFileRoutes(project, options.manifest.views ?? [], []);
    guestEntryAbs = join(outDir, 'guest-entry.tsx');
    await writeGuestSpaEntry(project, guestEntryAbs, merged.pageMetas, merged.slotMetas);
  }

  const portabilityDiagnostics: CompilerDiagnostic[] = [
    ...scanSourcesForUnsafePatterns(project.rootDir, [backendEntry]),
  ];
  let backendBundle: Awaited<ReturnType<typeof bundleEntry>>;
  try {
    backendBundle = await bundleEntry(
      project,
      backendEntry,
      backendOut,
      sourcemap,
      portabilityDiagnostics,
    );
  } catch (err) {
    if (err instanceof CompilerError) throw err;
    // esbuild throws on build failure
    const message = err instanceof Error ? err.message : String(err);
    diagnostics.push(...portabilityDiagnostics);
    throw new CompilerError('VALIDATION_FAILED', `backend bundle failed: ${message}`, {
      diagnostics: [...diagnostics, ...portabilityDiagnostics],
      cause: err,
    });
  }
  diagnostics.push(...portabilityDiagnostics);

  const errorPortability = portabilityDiagnostics.filter((d) => d.severity === 'error');
  if (errorPortability.length > 0) {
    throw new CompilerError('VALIDATION_FAILED', 'portability checks failed', {
      diagnostics,
    });
  }

  await writeFile(backendOut, backendBundle.text, 'utf8');
  if (backendBundle.mapText !== undefined) {
    await writeFile(`${backendOut}.map`, backendBundle.mapText, 'utf8');
  }

  const backend: CompileBundle = {
    path: backendOut,
    text: backendBundle.text,
    ...(backendBundle.mapText !== undefined ? { mapText: backendBundle.mapText } : {}),
  };

  let ui: CompileBundle | undefined;
  let uiHtml: string | undefined;
  let metafile = backendBundle.metafile;

  const uiRel = options.uiEntry ?? options.manifest.entryPoints.ui;
  const uiEntryAbs =
    guestEntryAbs !== undefined
      ? guestEntryAbs
      : uiRel !== undefined
        ? join(project.rootDir, uiRel)
        : undefined;
  if (uiEntryAbs !== undefined) {
    const uiOut = join(outDir, 'ui.js');
    const uiPortability: CompilerDiagnostic[] = [];
    try {
      // Browser guest SPA (ADR-0012). File routes always compile to this path.
      const uiBundle = await bundleGuestEntry(project, uiEntryAbs, uiOut, sourcemap, uiPortability);
      diagnostics.push(...uiPortability);
      if (uiPortability.some((d) => d.severity === 'error')) {
        throw new CompilerError('VALIDATION_FAILED', 'UI portability checks failed', {
          diagnostics,
        });
      }
      await writeFile(uiOut, uiBundle.text, 'utf8');
      if (uiBundle.mapText !== undefined) {
        await writeFile(`${uiOut}.map`, uiBundle.mapText, 'utf8');
      }
      uiHtml = GUEST_INDEX_HTML;
      await writeFile(join(outDir, 'ui.index.html'), uiHtml, 'utf8');
      ui = {
        path: uiOut,
        text: uiBundle.text,
        ...(uiBundle.mapText !== undefined ? { mapText: uiBundle.mapText } : {}),
      };
      metafile = {
        inputs: { ...metafile.inputs, ...uiBundle.metafile.inputs },
        outputs: { ...metafile.outputs, ...uiBundle.metafile.outputs },
      };
    } catch (err) {
      if (err instanceof CompilerError) throw err;
      throw new CompilerError(
        'VALIDATION_FAILED',
        `UI bundle failed: ${err instanceof Error ? err.message : String(err)}`,
        { diagnostics, cause: err },
      );
    }
  }

  const result: CompileResult = {
    ok: true,
    diagnostics,
    backend,
    metafile,
  };
  if (ui !== undefined) {
    return { ...result, ui, ...(uiHtml !== undefined ? { uiHtml } : {}) };
  }
  return result;
}
