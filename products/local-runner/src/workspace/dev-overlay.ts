/**
 * Development overlay: watch linked source, debounced rebuilds, last-known-good retention,
 * diagnostics, and hot-reload epoch for the shell (Phase 14.02).
 *
 * Never auto-applies destructive schemas, new grants, or incompatible interface changes —
 * rebuilds only produce overlay artifacts; install/release still require explicit plans.
 */
import { watch, type FSWatcher } from 'node:fs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  cpSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  approveTrust,
  buildArtifact,
  checkProjectGenerated,
  compileApp,
  extractManifest,
  resolveProject,
  type CompilerDiagnostic,
} from '@meitheal/compiler';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { createAppRegistry, listSchemaVersions, openDatabase } from '@meitheal/adapter-sqlite';
import type { AppManifest, ManifestGrantRequest } from '@meitheal/manifest';
import { diffSchemas, type SchemaIR, type SemverBump } from '@meitheal/schema';
import { listLinkedApps, type LinkedAppRecord } from '../apps/linked-apps.js';
import type { Logger } from '../runtime/logger.js';

export const DEFAULT_DEV_DEBOUNCE_MS = 300;

export interface DevOverlayAppState {
  readonly appId: string;
  readonly sourceDir: string;
  readonly status: 'idle' | 'building' | 'ready' | 'broken';
  readonly lastGoodDir: string | null;
  readonly lastAttemptDir: string | null;
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly lastBuiltAt: string | null;
  readonly lastError: string | null;
  readonly overlayDigest: string | null;
  /** Set after a successful build: what installing this overlay would change. Never applied here. */
  readonly preview?: OverlayChangePreview;
}

export interface OverlayChangePreview {
  readonly installedVersion: string | null;
  readonly newGrants: readonly ManifestGrantRequest[];
  readonly schemaChanges: readonly {
    readonly schemaId: string;
    readonly fromVersion: string | null;
    readonly toVersion: string;
    readonly suggestedBump: SemverBump | 'new';
    readonly breaking: boolean;
    readonly changes: readonly string[];
  }[];
  /** True when an explicit install plan + approval is needed before any of this takes effect. */
  readonly requiresApproval: boolean;
  readonly applied: false;
}

export interface DevOverlayStatus {
  readonly enabled: boolean;
  readonly reloadEpoch: number;
  readonly debounceMs: number;
  readonly apps: readonly DevOverlayAppState[];
}

export interface DevOverlayController {
  readonly status: () => DevOverlayStatus;
  readonly rebuild: (appId?: string) => Promise<void>;
  readonly stop: () => void;
}

export interface StartDevOverlayOptions {
  paths: WorkspacePaths;
  logger: Logger;
  debounceMs?: number;
  /** When false, do not start filesystem watchers (tests can call rebuild manually). */
  watch?: boolean;
  /** Injected clock for tests. */
  now?: () => Date;
  /** Notify listeners (e.g. shell SSE / tests) when reloadEpoch bumps. */
  onReload?: (epoch: number, appId: string) => void;
}

function overlayRoot(paths: WorkspacePaths): string {
  return join(paths.stateDir, 'dev-overlay');
}

function appOverlayDir(paths: WorkspacePaths, appId: string): string {
  return join(overlayRoot(paths), appId.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

function grantCovered(request: ManifestGrantRequest, approved: readonly ManifestGrantRequest[]) {
  return request.operations.every((op) =>
    approved.some((a) => a.resource === request.resource && a.operations.includes(op)),
  );
}

/** Compare a built overlay with the active installed release of the same app (read-only). */
export function previewOverlayChanges(
  paths: WorkspacePaths,
  manifest: AppManifest,
  schemas: readonly SchemaIR[],
): OverlayChangePreview {
  const db = openDatabase(paths.controlDb, { readOnly: true, wal: true });
  try {
    const pin = createAppRegistry(db)
      .getActiveRelease()
      ?.apps.find((a) => a.appId === manifest.id);
    const approved = pin?.grantsApproved ?? [];
    const newGrants = manifest.grants.filter((g) => !grantCovered(g, approved));
    const schemaChanges = schemas.map((next) => {
      const deployed = pin?.schemaDeployments.find((d) => d.schemaId === next.id);
      const prev = deployed
        ? listSchemaVersions(db, next.id).find((v) => v.version === deployed.version)?.definition
        : undefined;
      if (!deployed || !prev) {
        return {
          schemaId: next.id,
          fromVersion: null,
          toVersion: next.version,
          suggestedBump: 'new' as const,
          breaking: false,
          changes: [],
        };
      }
      const diff = diffSchemas(prev, next);
      return {
        schemaId: next.id,
        fromVersion: deployed.version,
        toVersion: next.version,
        suggestedBump: diff.suggestedBump,
        breaking: diff.changes.some((c) => c.classification === 'breaking'),
        changes: diff.changes.map((c) => c.preview),
      };
    });
    return {
      installedVersion: pin?.version ?? null,
      newGrants,
      schemaChanges,
      requiresApproval:
        pin === undefined ||
        newGrants.length > 0 ||
        schemaChanges.some((s) => s.suggestedBump !== 'none'),
      applied: false,
    };
  } finally {
    db.close();
  }
}

async function buildLinkedApp(
  paths: WorkspacePaths,
  linked: LinkedAppRecord,
  now: () => Date,
  logger: Logger,
): Promise<DevOverlayAppState> {
  const base = appOverlayDir(paths, linked.appId);
  const staging = join(base, '.staging');
  const lastGood = join(base, 'last-good');
  const broken = join(base, 'broken');
  mkdirSync(base, { recursive: true, mode: 0o700 });

  const stateBase = {
    appId: linked.appId,
    sourceDir: linked.sourceDir,
    lastGoodDir: existsSync(lastGood) ? lastGood : null,
  };

  if (!linked.trusted) {
    return {
      ...stateBase,
      status: 'broken',
      lastAttemptDir: null,
      diagnostics: [
        {
          severity: 'error',
          code: 'TRUST_REQUIRED',
          message: 'Linked app is not trusted; re-link with --trust',
        },
      ],
      lastBuiltAt: null,
      lastError: 'not trusted',
      overlayDigest: null,
    };
  }

  try {
    const project = resolveProject(linked.sourceDir);
    const trusted = await approveTrust({
      projectDir: project.rootDir,
      reason: 'platform dev overlay rebuild',
    });
    const extracted = await extractManifest(project, { trusted, timeoutMs: 60_000 });
    const genCheck = await checkProjectGenerated(project, {
      manifest: extracted.manifest,
      schemas: extracted.schemas,
    });
    if (!genCheck.ok) {
      const diags: CompilerDiagnostic[] = [
        {
          severity: 'error',
          code: 'GENERATED_STALE',
          message: genCheck.reason ?? 'generated types are stale',
        },
      ];
      writeDiagnostics(base, diags);
      logger.log('warn', 'dev.overlay.stale-types', { appId: linked.appId });
      return {
        ...stateBase,
        status: 'broken',
        lastAttemptDir: null,
        diagnostics: diags,
        lastBuiltAt: now().toISOString(),
        lastError: 'generated types stale',
        overlayDigest: null,
      };
    }

    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const compileOut = join(base, 'compile');
    rmSync(compileOut, { recursive: true, force: true });
    mkdirSync(compileOut, { recursive: true });
    const compiled = await compileApp(project, {
      manifest: extracted.manifest,
      schemas: extracted.schemas,
      outDir: compileOut,
    });
    const desc = await buildArtifact({
      project,
      manifest: extracted.manifest,
      compile: compiled,
      outDir: staging,
      schemas: extracted.schemas,
      ...(genCheck.inputsDigest !== undefined
        ? { typegenInputsDigest: genCheck.inputsDigest }
        : {}),
    });

    // Promote staging → last-good (retain previous last-good until rename succeeds).
    const nextGood = join(base, `.next-good-${Date.now()}`);
    rmSync(nextGood, { recursive: true, force: true });
    renameSync(staging, nextGood);
    if (existsSync(lastGood)) {
      rmSync(join(base, 'previous-good'), { recursive: true, force: true });
      renameSync(lastGood, join(base, 'previous-good'));
    }
    renameSync(nextGood, lastGood);
    rmSync(broken, { recursive: true, force: true });
    writeDiagnostics(base, compiled.diagnostics);
    writeFileSync(
      join(base, 'overlay.json'),
      `${JSON.stringify(
        {
          appId: linked.appId,
          digest: desc.digest,
          builtAt: now().toISOString(),
          sourceDir: linked.sourceDir,
          kind: 'development-overlay',
          note: 'Not equivalent to an immutable installed release.',
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const preview = previewOverlayChanges(paths, extracted.manifest, extracted.schemas);
    writeFileSync(join(base, 'preview.json'), `${JSON.stringify(preview, null, 2)}\n`, {
      mode: 0o600,
    });
    logger.log('info', 'dev.overlay.ready', {
      appId: linked.appId,
      digest: desc.digest,
      requiresApproval: preview.requiresApproval,
    });
    return {
      ...stateBase,
      status: 'ready',
      lastGoodDir: lastGood,
      lastAttemptDir: lastGood,
      diagnostics: compiled.diagnostics,
      lastBuiltAt: now().toISOString(),
      lastError: null,
      overlayDigest: desc.digest,
      preview,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const diags: CompilerDiagnostic[] =
      error && typeof error === 'object' && 'diagnostics' in error
        ? ((error as { diagnostics: CompilerDiagnostic[] }).diagnostics ?? [])
        : [{ severity: 'error', code: 'BUILD_FAILED', message }];
    writeDiagnostics(base, diags);
    // Retain last-good; copy attempt into broken/ for inspection when possible.
    rmSync(broken, { recursive: true, force: true });
    if (existsSync(staging)) {
      try {
        renameSync(staging, broken);
      } catch {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    logger.log('error', 'dev.overlay.broken', { appId: linked.appId, message });
    return {
      ...stateBase,
      status: 'broken',
      lastAttemptDir: existsSync(broken) ? broken : null,
      diagnostics: diags,
      lastBuiltAt: now().toISOString(),
      lastError: message,
      overlayDigest: null,
    };
  }
}

function writeDiagnostics(base: string, diags: readonly CompilerDiagnostic[]): void {
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'diagnostics.json'), `${JSON.stringify(diags, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function startDevOverlay(options: StartDevOverlayOptions): DevOverlayController {
  const debounceMs = options.debounceMs ?? DEFAULT_DEV_DEBOUNCE_MS;
  const now = options.now ?? (() => new Date());
  const states = new Map<string, DevOverlayAppState>();
  const timers = new Map<string, NodeJS.Timeout>();
  const watchers: FSWatcher[] = [];
  let reloadEpoch = 0;
  let stopped = false;

  const linked = () => listLinkedApps(options.paths).filter((a) => a.trusted);

  const schedule = (appId: string): void => {
    if (stopped) return;
    const prev = timers.get(appId);
    if (prev) clearTimeout(prev);
    timers.set(
      appId,
      setTimeout(() => {
        timers.delete(appId);
        void rebuildOne(appId);
      }, debounceMs),
    );
  };

  // One build per app at a time (they share a staging dir); requests during a build coalesce into one rerun.
  const inflight = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  const rebuildOne = (appId: string): Promise<void> => {
    const current = inflight.get(appId);
    if (current) {
      pending.add(appId);
      return current;
    }
    const run = (async () => {
      try {
        do {
          pending.delete(appId);
          await buildOnce(appId);
        } while (pending.has(appId) && !stopped);
      } finally {
        inflight.delete(appId);
      }
    })();
    inflight.set(appId, run);
    return run;
  };

  const buildOnce = async (appId: string): Promise<void> => {
    const rec = linked().find((a) => a.appId === appId);
    if (!rec) return;
    states.set(appId, {
      appId,
      sourceDir: rec.sourceDir,
      status: 'building',
      lastGoodDir: states.get(appId)?.lastGoodDir ?? null,
      lastAttemptDir: states.get(appId)?.lastAttemptDir ?? null,
      diagnostics: [],
      lastBuiltAt: states.get(appId)?.lastBuiltAt ?? null,
      lastError: null,
      overlayDigest: states.get(appId)?.overlayDigest ?? null,
    });
    const next = await buildLinkedApp(options.paths, rec, now, options.logger);
    const prev = states.get(appId);
    states.set(appId, next);
    if (next.status === 'ready' && next.overlayDigest !== prev?.overlayDigest) {
      reloadEpoch += 1;
      options.onReload?.(reloadEpoch, appId);
      writeFileSync(
        join(overlayRoot(options.paths), 'reload-epoch.json'),
        `${JSON.stringify({ epoch: reloadEpoch, appId, at: now().toISOString() })}\n`,
        { mode: 0o600 },
      );
    }
  };

  const rebuildAll = async (): Promise<void> => {
    for (const a of linked()) {
      await rebuildOne(a.appId);
    }
  };

  // Seed watchers
  if (options.watch !== false) {
    for (const a of linked()) {
      if (!existsSync(a.sourceDir)) continue;
      try {
        const w = watch(a.sourceDir, { recursive: true }, (_event, filename) => {
          if (typeof filename === 'string') {
            // Ignore overlay / build / node_modules noise
            if (
              filename.includes('node_modules') ||
              filename.includes('.platform') ||
              filename.includes('.platform-build') ||
              filename.includes('dist/')
            ) {
              return;
            }
          }
          schedule(a.appId);
        });
        watchers.push(w);
      } catch (error) {
        options.logger.log('warn', 'dev.overlay.watch-failed', {
          appId: a.appId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // Initial build (async, non-blocking for controller return)
  void rebuildAll();

  return {
    status: () => ({
      enabled: true,
      reloadEpoch,
      debounceMs,
      apps: linked().map(
        (a) =>
          states.get(a.appId) ?? {
            appId: a.appId,
            sourceDir: a.sourceDir,
            status: 'idle' as const,
            lastGoodDir: existsSync(join(appOverlayDir(options.paths, a.appId), 'last-good'))
              ? join(appOverlayDir(options.paths, a.appId), 'last-good')
              : null,
            lastAttemptDir: null,
            diagnostics: [],
            lastBuiltAt: null,
            lastError: null,
            overlayDigest: null,
          },
      ),
    }),
    rebuild: async (appId) => {
      if (appId) await rebuildOne(appId);
      else await rebuildAll();
    },
    stop: () => {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
      watchers.length = 0;
    },
  };
}

/** Read last-good overlay artifact dir for an app, if any. */
export function resolveLastGoodOverlay(paths: WorkspacePaths, appId: string): string | undefined {
  const dir = join(appOverlayDir(paths, appId), 'last-good');
  return existsSync(dir) ? dir : undefined;
}

/** Copy last-good overlay into a destination (tests / manual promote). */
export function copyLastGoodOverlay(paths: WorkspacePaths, appId: string, destDir: string): void {
  const src = resolveLastGoodOverlay(paths, appId);
  if (!src) {
    throw new Error(`No last-good overlay for ${appId}`);
  }
  mkdirSync(destDir, { recursive: true });
  for (const name of readdirSync(src)) {
    cpSync(join(src, name), join(destDir, name), { recursive: true });
  }
}

export function readReloadEpoch(paths: WorkspacePaths): number {
  const file = join(overlayRoot(paths), 'reload-epoch.json');
  if (!existsSync(file)) return 0;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { epoch?: number };
    return typeof raw.epoch === 'number' ? raw.epoch : 0;
  } catch {
    return 0;
  }
}
