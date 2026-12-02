/**
 * Discover Next-like file routes under `routes/` and `slots/`.
 * Path → route: `routes/customers/[customerId]/page.tsx` → `/customers/:customerId`.
 *
 * Pages/slots are React components (ADR-0012). Default export = component;
 * named `metadata` export carries title / implements / slot target (Next-like).
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import type {
  AuthMode,
  ManifestContribution,
  ManifestExtension,
  ManifestViewDeclare,
} from '@meitheal/manifest';
import { parseSourceDirectives } from './directives.js';
import { CompilerError, diagnostic, type CompilerDiagnostic } from './errors.js';
import { writeDiscoveredBackendEntry } from './backend-entry.js';
import { loadModuleExports, walkFiles } from './module-loader.js';
import type { ProjectLayout } from './project.js';

function relImport(fromFile: string, toAbs: string): string {
  let rel = relative(dirname(fromFile), toAbs).split(sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

const PAGE_NAMES = new Set(['page.ts', 'page.tsx', 'page.js', 'page.mjs']);
const SLOT_NAMES = new Set(['slot.ts', 'slot.tsx', 'slot.js', 'slot.mjs']);

export interface DiscoveredPageFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly route: string;
}

export interface DiscoveredSlotFile {
  readonly absPath: string;
  readonly relPath: string;
  /** Folder name under slots/ (e.g. `notes-panel`). */
  readonly folderName: string;
}

export interface FileRouteDiscovery {
  readonly pages: readonly DiscoveredPageFile[];
  readonly slots: readonly DiscoveredSlotFile[];
}

export interface LoadedPageMeta {
  readonly file: DiscoveredPageFile;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly navLabel?: string;
  readonly route: string;
  readonly implements?: { readonly interface: string; readonly range: string };
  readonly uiMode: 'react-guest';
  /** From a `"use no-auth"` / `"use session"` directive at the top of `page.tsx` (ADR-0013). */
  readonly authMode?: AuthMode;
}

export interface LoadedSlotMeta {
  readonly file: DiscoveredSlotFile;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly target: { readonly interface: string; readonly range: string; readonly slot: string };
  readonly contributionId: string;
  readonly extensionId: string;
  readonly order: number;
  readonly roles?: readonly string[];
  readonly uiMode: 'react-guest';
}

export interface FileRouteMergeResult {
  readonly views: readonly ManifestViewDeclare[];
  readonly extensions: readonly ManifestExtension[];
  readonly pageMetas: readonly LoadedPageMeta[];
  readonly slotMetas: readonly LoadedSlotMeta[];
  readonly diagnostics: readonly CompilerDiagnostic[];
}

function walkNamedFiles(root: string, names: ReadonlySet<string>): string[] {
  return walkFiles(root, (name) => names.has(name));
}

/** Convert path segments (`customers`, `[customerId]`) to a route (`/customers/:customerId`). */
export function pathSegmentsToRoute(segments: readonly string[]): string {
  if (segments.length === 0) return '/';
  const parts = segments.map((seg) => {
    const m = /^\[([a-zA-Z][a-zA-Z0-9]*)\]$/.exec(seg);
    if (m) return `:${m[1]}`;
    return seg;
  });
  return `/${parts.join('/')}`;
}

function pathToRoute(routesRoot: string, pageAbs: string): string {
  const rel = relative(routesRoot, dirname(pageAbs)).split(sep).join('/');
  if (!rel || rel === '.') return '/';
  return pathSegmentsToRoute(rel.split('/'));
}

export function discoverFileRoutes(project: ProjectLayout): FileRouteDiscovery {
  const routesRoot = join(project.rootDir, 'routes');
  const slotsRoot = join(project.rootDir, 'slots');
  const pages: DiscoveredPageFile[] = [];
  for (const abs of walkNamedFiles(routesRoot, PAGE_NAMES)) {
    const rel = relative(project.rootDir, abs).split(sep).join('/');
    pages.push({ absPath: abs, relPath: rel, route: pathToRoute(routesRoot, abs) });
  }
  const slots: DiscoveredSlotFile[] = [];
  for (const abs of walkNamedFiles(slotsRoot, SLOT_NAMES)) {
    const rel = relative(project.rootDir, abs).split(sep).join('/');
    const folderName = relative(slotsRoot, dirname(abs)).split(sep)[0] ?? '';
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(folderName)) {
      throw new CompilerError('VALIDATION_FAILED', `invalid slot folder "${folderName}"`, {
        diagnostics: [
          diagnostic('error', 'FILE_SLOT_NAME', `invalid slot folder "${folderName}"`, {
            file: rel,
          }),
        ],
      });
    }
    slots.push({ absPath: abs, relPath: rel, folderName });
  }

  return { pages, slots };
}

/** Page auth mode from file directives. `"use api-key"` is not meaningful for pages. */
function readPageAuthMode(file: DiscoveredPageFile): AuthMode | undefined {
  const { authMode } = parseSourceDirectives(readFileSync(file.absPath, 'utf8'));
  if (authMode === 'api-key') {
    throw new CompilerError(
      'CAPABILITY_UNAVAILABLE',
      `${file.relPath}: "use api-key" is not supported for pages (use it on functions/ or api/ routes)`,
      {
        diagnostics: [
          diagnostic(
            'error',
            'FILE_PAGE_AUTH_UNSUPPORTED',
            '"use api-key" is not supported for pages',
            { file: file.relPath },
          ),
        ],
      },
    );
  }
  // Absent ≡ session; only persist the non-default mode.
  return authMode === 'none' ? 'none' : undefined;
}

function asPageMeta(file: DiscoveredPageFile, mod: Record<string, unknown>): LoadedPageMeta {
  if (typeof mod['default'] !== 'function' && typeof mod['default'] !== 'object') {
    throw new CompilerError(
      'VALIDATION_FAILED',
      `${file.relPath} must default-export a React page component`,
      {
        diagnostics: [
          diagnostic(
            'error',
            'FILE_PAGE_EXPORT',
            `${file.relPath} must default-export a React page component`,
            { file: file.relPath },
          ),
        ],
      },
    );
  }
  const meta = mod['metadata'];
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new CompilerError(
      'VALIDATION_FAILED',
      `${file.relPath} must export const metadata = { id, title, ... }`,
      {
        diagnostics: [
          diagnostic(
            'error',
            'FILE_PAGE_METADATA',
            `${file.relPath} must export const metadata = { id, title, ... }`,
            { file: file.relPath },
          ),
        ],
      },
    );
  }
  const rec = meta as Record<string, unknown>;
  const id = String(rec['id'] ?? '');
  const title = String(rec['title'] ?? '');
  if (!id || !title) {
    throw new CompilerError('VALIDATION_FAILED', `${file.relPath} metadata requires id and title`, {
      diagnostics: [
        diagnostic('error', 'FILE_PAGE_METADATA', 'metadata requires id and title', {
          file: file.relPath,
        }),
      ],
    });
  }
  const version = typeof rec['version'] === 'string' ? rec['version'] : '1.0.0';
  const route =
    typeof rec['route'] === 'string' && rec['route'].length > 0 ? rec['route'] : file.route;
  const impl = rec['implements'] as { interface?: string; range?: string } | undefined;
  const navLabel = typeof rec['navLabel'] === 'string' ? rec['navLabel'] : undefined;
  const authMode = readPageAuthMode(file);
  return {
    file,
    id,
    version,
    title,
    route,
    uiMode: 'react-guest',
    ...(authMode !== undefined ? { authMode } : {}),
    ...(navLabel !== undefined ? { navLabel } : {}),
    ...(impl?.interface !== undefined && impl.range !== undefined
      ? { implements: { interface: impl.interface, range: impl.range } }
      : {}),
  };
}

function asSlotMeta(file: DiscoveredSlotFile, mod: Record<string, unknown>): LoadedSlotMeta {
  if (typeof mod['default'] !== 'function' && typeof mod['default'] !== 'object') {
    throw new CompilerError(
      'VALIDATION_FAILED',
      `${file.relPath} must default-export a React slot component`,
      {
        diagnostics: [
          diagnostic(
            'error',
            'FILE_SLOT_EXPORT',
            `${file.relPath} must default-export a React slot component`,
            { file: file.relPath },
          ),
        ],
      },
    );
  }
  const meta = mod['metadata'];
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new CompilerError(
      'VALIDATION_FAILED',
      `${file.relPath} must export const metadata = { id, title, target, ... }`,
      {
        diagnostics: [
          diagnostic(
            'error',
            'FILE_SLOT_METADATA',
            `${file.relPath} must export const metadata = { id, title, target, ... }`,
            { file: file.relPath },
          ),
        ],
      },
    );
  }
  const rec = meta as Record<string, unknown>;
  const id = String(rec['id'] ?? '');
  const title = String(rec['title'] ?? '');
  const target = rec['target'] as LoadedSlotMeta['target'] | undefined;
  if (!id || !title || !target?.interface || !target.range || !target.slot) {
    throw new CompilerError(
      'VALIDATION_FAILED',
      `${file.relPath} metadata requires id, title, and target`,
      {
        diagnostics: [
          diagnostic('error', 'FILE_SLOT_METADATA', 'metadata requires id, title, target', {
            file: file.relPath,
          }),
        ],
      },
    );
  }
  return {
    file,
    id,
    version: typeof rec['version'] === 'string' ? rec['version'] : '1.0.0',
    title,
    target,
    contributionId: String(rec['contributionId'] ?? file.folderName),
    extensionId: String(rec['extensionId'] ?? `file-slot.${file.folderName}`),
    order: typeof rec['order'] === 'number' ? rec['order'] : 100,
    uiMode: 'react-guest',
    ...(Array.isArray(rec['roles']) ? { roles: rec['roles'] as string[] } : {}),
  };
}

/**
 * Load discovered page/slot modules and produce manifest view + extension fragments.
 */
export async function loadAndMergeFileRoutes(
  project: ProjectLayout,
  existingViews: readonly ManifestViewDeclare[] = [],
  existingExtensions: readonly ManifestExtension[] = [],
): Promise<FileRouteMergeResult> {
  const discovery = discoverFileRoutes(project);
  const diagnostics: CompilerDiagnostic[] = [];
  const pageMetas: LoadedPageMeta[] = [];
  const slotMetas: LoadedSlotMeta[] = [];

  for (const page of discovery.pages) {
    const mod = await loadModuleExports(project, page.absPath, page.relPath);
    pageMetas.push(asPageMeta(page, mod));
  }
  for (const slot of discovery.slots) {
    const mod = await loadModuleExports(project, slot.absPath, slot.relPath);
    slotMetas.push(asSlotMeta(slot, mod));
  }

  const viewById = new Map<string, ManifestViewDeclare>();
  for (const v of existingViews) viewById.set(v.id, v);

  for (const p of pageMetas) {
    const declare: ManifestViewDeclare = {
      id: p.id,
      title: p.title,
      route: p.route,
      uiMode: 'react-guest',
      ...(p.navLabel !== undefined ? { navLabel: p.navLabel } : {}),
      ...(p.implements !== undefined ? { implements: p.implements } : {}),
      ...(p.authMode !== undefined ? { authMode: p.authMode } : {}),
    };
    if (viewById.has(p.id)) {
      diagnostics.push(
        diagnostic(
          'warning',
          'FILE_ROUTE_VIEW_OVERRIDE',
          `file route page "${p.id}" overrides explicit views entry`,
          { file: p.file.relPath },
        ),
      );
    }
    viewById.set(p.id, declare);
  }

  for (const s of slotMetas) {
    viewById.set(s.id, {
      id: s.id,
      title: s.title,
      uiMode: 'react-guest',
    });
  }

  const extMap = new Map<string, ManifestExtension>();
  for (const ext of existingExtensions) {
    extMap.set(ext.id, {
      id: ext.id,
      interface: ext.interface,
      contributions: [...ext.contributions],
    });
  }

  for (const s of slotMetas) {
    const existing = extMap.get(s.extensionId);
    const contribution: ManifestContribution = {
      id: s.contributionId,
      slot: s.target.slot,
      view: s.id,
      title: s.title,
      order: s.order,
      uiProtocol: '^1.0.0',
      ...(s.roles !== undefined ? { roles: s.roles } : {}),
    };
    if (existing) {
      if (
        existing.interface.id !== s.target.interface ||
        existing.interface.range !== s.target.range
      ) {
        diagnostics.push(
          diagnostic(
            'error',
            'FILE_SLOT_EXTENSION_CONFLICT',
            `slot extension "${s.extensionId}" targets conflicting interfaces`,
            { file: s.file.relPath },
          ),
        );
        continue;
      }
      const contribs = existing.contributions.filter((c) => c.id !== contribution.id);
      contribs.push(contribution);
      extMap.set(s.extensionId, {
        id: s.extensionId,
        interface: existing.interface,
        contributions: contribs,
      });
    } else {
      extMap.set(s.extensionId, {
        id: s.extensionId,
        interface: { id: s.target.interface, range: s.target.range },
        contributions: [contribution],
      });
    }
  }

  return {
    views: [...viewById.values()],
    extensions: [...extMap.values()],
    pageMetas,
    slotMetas,
    diagnostics,
  };
}

/**
 * Backend entry for file routes only (no discovered functions / API routes).
 * Prefer {@link writeDiscoveredBackendEntry}; kept for API compatibility.
 */
export async function writeFileRouteBackendEntry(
  project: ProjectLayout,
  backendRel: string,
  outFile: string,
  _pages: readonly DiscoveredPageFile[],
  _slots: readonly DiscoveredSlotFile[],
): Promise<void> {
  await writeDiscoveredBackendEntry(project, backendRel, outFile, { functions: [], apiRoutes: [] });
}

/**
 * Generate a single guest SPA that mounts the page/slot matching the shell init viewId.
 */
export async function writeGuestSpaEntry(
  project: ProjectLayout,
  outFile: string,
  pages: readonly LoadedPageMeta[],
  slots: readonly LoadedSlotMeta[],
): Promise<void> {
  await mkdir(dirname(outFile), { recursive: true });
  const lines: string[] = [];
  lines.push(`// Generated by @meitheal/compiler — Next-like guest SPA (ADR-0012)`);
  lines.push(`import { createGuestApp, useGuestContext } from '@meitheal/guest/react';`);
  pages.forEach((p, i) => {
    lines.push(`import Page${i} from ${JSON.stringify(relImport(outFile, p.file.absPath))};`);
  });
  slots.forEach((s, i) => {
    lines.push(`import Slot${i} from ${JSON.stringify(relImport(outFile, s.file.absPath))};`);
  });
  lines.push(`const pages = {`);
  pages.forEach((p, i) => {
    lines.push(`  ${JSON.stringify(p.id)}: Page${i},`);
  });
  lines.push(`};`);
  lines.push(`const slots = {`);
  slots.forEach((s, i) => {
    lines.push(`  ${JSON.stringify(s.id)}: Slot${i},`);
  });
  lines.push(`};`);
  lines.push(`function GuestRoot() {`);
  lines.push(`  const { viewId, params, ready } = useGuestContext();`);
  lines.push(`  if (!ready || !viewId) return null;`);
  lines.push(`  const Comp = pages[viewId] ?? slots[viewId];`);
  lines.push(`  if (!Comp) return <div>Unknown view: {viewId}</div>;`);
  lines.push(`  return <Comp params={params ?? {}} />;`);
  lines.push(`}`);
  lines.push(`createGuestApp({ render: () => <GuestRoot /> });`);
  await writeFile(outFile, lines.join('\n') + '\n', 'utf8');
}
