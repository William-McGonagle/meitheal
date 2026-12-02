import { mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';

const compilerRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TMP_ROOT = join(compilerRoot, 'test', '.tmp');

let tmpCounter = 0;
const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir === undefined) break;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore busy files on some platforms
    }
  }
});

export function makeTempProject(name?: string): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  tmpCounter += 1;
  const dir = join(TMP_ROOT, `${name ?? 'proj'}-${process.pid}-${tmpCounter}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

/** Symlink workspace @meitheal packages so the fixture resolves like a monorepo app. */
export function linkPlatformPackages(projectDir: string): void {
  const nm = join(projectDir, 'node_modules', '@meitheal');
  mkdirSync(nm, { recursive: true });
  const workspacePkgs = ['contracts', 'manifest', 'schema', 'policy', 'workflows', 'ui-protocol'];
  for (const pkg of workspacePkgs) {
    // Prefer the real package directory (not pnpm's nested symlink farm).
    const sibling = join(compilerRoot, '..', pkg);
    const link = join(nm, pkg);
    if (existsSync(link)) continue;
    if (existsSync(sibling)) {
      try {
        symlinkSync(sibling, link, 'dir');
      } catch {
        // already linked
      }
      continue;
    }
    const nested = join(compilerRoot, 'node_modules', '@meitheal', pkg);
    if (existsSync(nested)) {
      try {
        symlinkSync(nested, link, 'dir');
      } catch {
        // ignore
      }
    }
  }
  // zod — prefer the hoisted package under the compiler's node_modules
  const zodCandidates = [
    join(compilerRoot, 'node_modules', 'zod'),
    join(compilerRoot, '..', '..', 'node_modules', 'zod'),
  ];
  const zodLink = join(projectDir, 'node_modules', 'zod');
  mkdirSync(dirname(zodLink), { recursive: true });
  if (!existsSync(zodLink)) {
    for (const zodTarget of zodCandidates) {
      if (existsSync(zodTarget)) {
        try {
          symlinkSync(zodTarget, zodLink, 'dir');
        } catch {
          // ignore
        }
        break;
      }
    }
  }
}

export function writeLockfile(projectDir: string, kind: 'pnpm' | 'npm' | 'yarn' = 'pnpm'): void {
  const name =
    kind === 'pnpm' ? 'pnpm-lock.yaml' : kind === 'npm' ? 'package-lock.json' : 'yarn.lock';
  writeFileSync(join(projectDir, name), `# test lockfile\nlockfileVersion: '9.0'\n`, 'utf8');
}

export function writePackageJson(projectDir: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-app',
        version: '1.0.0',
        type: 'module',
        private: true,
        dependencies: {
          '@meitheal/manifest': 'workspace:*',
          '@meitheal/schema': 'workspace:*',
          zod: '4.6.7',
        },
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
}

export const MINIMAL_APP_TS = `import { z } from 'zod';
import { defineApp, defineFunction } from '@meitheal/manifest';
import { defineSchema, table, t } from '@meitheal/schema';

const notesSchema = defineSchema({
  id: 'notes.schema',
  version: '1.0.0',
  tables: {
    notes: table('notes', {
      id: 'tbl_note',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        content: t.text({ id: 'fld_content' }),
      },
    }),
  },
});

const createNote = defineFunction({
  id: 'notes.create',
  version: '1.0.0',
  input: z.object({ content: z.string() }),
  output: z.object({ id: z.string() }),
  access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }] },
  requires: [{ id: 'db' }],
  handler: async (_ctx, input) => ({ id: 'n1-' + input.content.length }),
});

export const app = defineApp({
  id: 'fixture-notes',
  name: 'Fixture Notes',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }],
  schemas: [notesSchema],
  functions: [createNote],
  grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] }],
  entryPoints: {
    backend: 'backend.ts',
    migrations: [],
  },
});

export default app;
`;

export const MINIMAL_BACKEND_TS = `export interface BackendInput {
  readonly content: string;
}

export async function handle(input: BackendInput): Promise<{ id: string }> {
  return { id: 'ok-' + input.content.length };
}
`;

export const MINIMAL_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      verbatimModuleSyntax: true,
      types: [],
    },
    include: ['*.ts', 'schemas/**/*.ts', 'functions/**/*.ts'],
  },
  null,
  2,
);

export function scaffoldMinimalApp(projectDir: string): void {
  writePackageJson(projectDir);
  writeLockfile(projectDir);
  linkPlatformPackages(projectDir);
  writeFileSync(join(projectDir, 'app.ts'), MINIMAL_APP_TS, 'utf8');
  writeFileSync(join(projectDir, 'backend.ts'), MINIMAL_BACKEND_TS, 'utf8');
  writeFileSync(join(projectDir, 'tsconfig.json'), MINIMAL_TSCONFIG, 'utf8');
  mkdirSync(join(projectDir, 'schemas'), { recursive: true });
  mkdirSync(join(projectDir, 'functions'), { recursive: true });
}
