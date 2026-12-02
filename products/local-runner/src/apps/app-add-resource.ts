/**
 * `platform app add resource <name>` — generate a CRUD vertical slice:
 * schema + list/get/create functions (co-located handlers) + list/detail pages + optional API route.
 * File discovery (ADR-0013) picks them up; no app.ts edits required.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PlatformError } from '@meitheal/contracts';

const RESOURCE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD_NAME = /^[a-z][a-zA-Z0-9]{0,31}$/;

export interface AddResourceOptions {
  readonly projectDir: string;
  readonly appId: string;
  /** Singular resource name (`customer` → customers table, routes, functions). */
  readonly name: string;
  /** Database alias for grants / ctx.db (default: appId first segment or `app`). */
  readonly database?: string;
  /** Extra text fields beyond id/name (default: none). */
  readonly fields?: readonly string[];
  /** Also write `api/v1/<plural>/route.ts` (default true). */
  readonly api?: boolean;
}

export interface AddResourceResult {
  readonly resource: string;
  readonly plural: string;
  readonly files: readonly string[];
}

function pluralize(name: string): string {
  if (name.endsWith('s')) return name;
  if (name.endsWith('y') && name.length > 1 && !/[aeiou]y$/i.test(name)) {
    return `${name.slice(0, -1)}ies`;
  }
  return `${name}s`;
}

function pascal(name: string): string {
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
}

function camel(name: string): string {
  const p = pascal(name);
  return p.charAt(0).toLowerCase() + p.slice(1);
}

function shortId(name: string): string {
  return name.replace(/-/g, '_').slice(0, 24);
}

function writeText(root: string, rel: string, content: string, written: string[]): void {
  const abs = join(root, ...rel.split('/'));
  if (existsSync(abs)) {
    throw new PlatformError('CONFLICT', `refusing to overwrite existing file: ${rel}`);
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  written.push(rel);
}

function readAppIdFromProject(projectDir: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as {
      platform?: { appId?: string };
    };
    return typeof pkg.platform?.appId === 'string' ? pkg.platform.appId : undefined;
  } catch {
    return undefined;
  }
}

/** Prefer package.json platform.appId; fall back to parsing app.ts id when present. */
export function resolveProjectAppId(projectDir: string, explicit?: string): string {
  if (explicit && explicit.length > 0) return explicit;
  const fromPkg = readAppIdFromProject(projectDir);
  if (fromPkg) return fromPkg;
  try {
    const appTs = readFileSync(join(projectDir, 'app.ts'), 'utf8');
    const m = /id:\s*['"]([a-z][a-z0-9.-]*)['"]/.exec(appTs);
    if (m?.[1]) return m[1];
  } catch {
    // ignore
  }
  throw new PlatformError(
    'VALIDATION_FAILED',
    'could not resolve app id; pass --app <id> or set platform.appId in package.json',
  );
}

export function addResource(options: AddResourceOptions): AddResourceResult {
  const name = options.name.trim().toLowerCase();
  if (!RESOURCE_NAME.test(name)) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `resource name must match ${RESOURCE_NAME} (got "${options.name}")`,
    );
  }
  const plural = pluralize(name);
  const appId = options.appId;
  const dbAlias =
    options.database?.trim() ||
    (appId.includes('.') ? appId.slice(0, appId.indexOf('.')) : appId) ||
    'app';
  const extraFields = (options.fields ?? []).map((f) => f.trim()).filter(Boolean);
  for (const f of extraFields) {
    if (!FIELD_NAME.test(f) || f === 'id' || f === 'name') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `invalid extra field "${f}" (letters/digits, not id/name)`,
      );
    }
  }
  const withApi = options.api !== false;
  const written: string[] = [];
  const root = options.projectDir;
  if (!existsSync(join(root, 'app.ts'))) {
    throw new PlatformError('NOT_FOUND', `not an app project (missing app.ts): ${root}`);
  }

  const schemaId = `${appId}.${plural}`;
  const tableId = `tbl_${shortId(name)}`;
  const Pascal = pascal(name);
  const camelName = camel(name);
  const listFn = `${appId}.${plural}.list`;
  const getFn = `${appId}.${plural}.get`;
  const createFn = `${appId}.${plural}.create`;
  const listView = `${appId}.${plural}.list`;
  const detailView = `${appId}.${plural}.detail`;
  const apiListId = `${appId}.api.${plural}`;
  const apiOneId = `${appId}.api.${plural}.one`;

  const fieldDefs = [
    `        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),`,
    `        name: t.text({ id: 'fld_name' }),`,
    ...extraFields.map(
      (f, i) => `        ${f}: t.text({ id: 'fld_${shortId(f)}_${i}' }).nullable(),`,
    ),
  ].join('\n');

  const zodExtra = extraFields
    .map((f) => `  ${f}: z.string().max(500).nullable().optional(),`)
    .join('\n');
  const outExtra = extraFields.map((f) => `  ${f}: z.string().nullable(),`).join('\n');
  const rowTypeExtra = extraFields.map((f) => `  ${f}: string | null;`).join('\n');
  const createDataExtra = extraFields.map((f) => `      ${f}: input.${f} ?? null,`).join('\n');
  const tableMetaFields = [
    `      id: { id: 'fld_id', kind: 'uuid' as const, nullable: false },`,
    `      name: { id: 'fld_name', kind: 'text' as const, nullable: false },`,
    ...extraFields.map(
      (f, i) =>
        `      ${f}: { id: 'fld_${shortId(f)}_${i}', kind: 'text' as const, nullable: true },`,
    ),
  ].join('\n');

  writeText(
    root,
    `schemas/${plural}.ts`,
    `import { defineSchema, table, t } from '@meitheal/schema';

/** ${Pascal} schema — stable field/table IDs are versioned contracts. */
export const ${camelName}Schema = defineSchema({
  id: '${schemaId}',
  version: '1.0.0',
  tables: {
    ${plural}: table('${plural}', {
      id: '${tableId}',
      primaryKey: ['fld_id'],
      fields: {
${fieldDefs}
      },
    }),
  },
});
`,
    written,
  );

  const tablesConst = `const ${camelName}Tables = {
  ${plural}: {
    tableId: '${tableId}',
    primaryKey: ['id'],
    fields: {
${tableMetaFields}
    },
  },
} as const satisfies Readonly<Record<string, DbTableMeta>>;
`;

  writeText(
    root,
    `functions/list-${plural}.ts`,
    `import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { createDbClient, type DbTableMeta } from '@meitheal/sdk';

${tablesConst}
/** After \`platform app types --trust\`, prefer generated create${pascal(plural)}Db. */

export const list${Pascal}s = defineFunction({
  id: '${listFn}',
  version: '1.0.0',
  input: z.object({
    limit: z.number().int().min(1).max(100).optional(),
    q: z.string().max(200).optional(),
  }),
  output: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
${outExtra}
      }),
    ),
  }),
  access: { grants: [{ resource: 'db/${dbAlias}/table/${tableId}', operations: ['read'] }] },
  requires: [{ id: 'db' }],
  handler: async (ctx: FunctionCtx, input) => {
    const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
    const limit = input.limit ?? 50;
    const page = await db.${plural}.findMany({ limit });
    const q = input.q?.trim().toLowerCase();
    const filtered = q
      ? page.rows.filter((r) => String(r.name).toLowerCase().includes(q))
      : page.rows;
    return { rows: filtered };
  },
});
`,
    written,
  );

  writeText(
    root,
    `functions/get-${name}.ts`,
    `import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { createDbClient, type DbTableMeta } from '@meitheal/sdk';

${tablesConst}

export const get${Pascal} = defineFunction({
  id: '${getFn}',
  version: '1.0.0',
  input: z.object({ id: z.string().min(1) }),
  output: z.object({
    id: z.string(),
    name: z.string(),
${outExtra}
  }),
  access: { grants: [{ resource: 'db/${dbAlias}/table/${tableId}', operations: ['read'] }] },
  requires: [{ id: 'db' }],
  handler: async (ctx: FunctionCtx, input) => {
    const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
    const row = await db.${plural}.findById(input.id);
    if (!row) throw new Error('${Pascal} not found: ' + input.id);
    return row;
  },
});
`,
    written,
  );

  writeText(
    root,
    `functions/create-${name}.ts`,
    `import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { createDbClient, type DbTableMeta } from '@meitheal/sdk';

${tablesConst}

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!c?.randomUUID) throw new Error('crypto.randomUUID is unavailable');
  return c.randomUUID();
}

export const create${Pascal} = defineFunction({
  id: '${createFn}',
  version: '1.0.0',
  input: z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1).max(200),
${zodExtra}
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
${outExtra}
  }),
  access: { grants: [{ resource: 'db/${dbAlias}/table/${tableId}', operations: ['create', 'read'] }] },
  requires: [{ id: 'db' }],
  handler: async (ctx: FunctionCtx, input) => {
    const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
    const id = input.id ?? newId();
    const written = await db.${plural}.create({
      id,
      name: input.name,
${createDataExtra}
    });
    if (!written.row) throw new Error('create returned no row');
    return written.row;
  },
});
`,
    written,
  );

  writeText(
    root,
    `routes/${plural}/page.tsx`,
    `import { useEffect, useState } from 'react';
import { useInvoke, useNavigate, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: '${listView}',
  title: '${Pascal}s',
  route: '/${plural}',
};

type Row = {
  id: string;
  name: string;
${rowTypeExtra}
};

export default function Page() {
  const invoke = useInvoke();
  const navigate = useNavigate();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async (filter: string) => {
    setLoading(true);
    try {
      const out = (await invoke('${listFn}', {
        limit: 50,
        ...(filter.trim() ? { q: filter.trim() } : {}),
      })) as { rows?: Row[] };
      setRows(Array.isArray(out?.rows) ? out.rows : []);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load('');
  }, []);

  return (
    <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 24, maxWidth: 960, margin: '0 auto' }}>
      <h1 style={{ fontSize: 28, margin: '0 0 8px' }}>${Pascal}s</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void load(q);
        }}
        style={{ display: 'flex', gap: 8, marginBottom: 16 }}
      >
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Filter by name…"
          style={{ flex: 1, padding: '8px 10px' }}
        />
        <button type="submit" disabled={loading}>
          {loading ? 'Loading…' : 'Apply'}
        </button>
      </form>
      {rows.length === 0 && !loading ? (
        <p style={{ color: '#666' }}>No ${plural} yet.</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {rows.map((r) => (
            <li key={r.id} style={{ padding: '8px 0', borderBottom: '1px solid #eee' }}>
              <button
                type="button"
                onClick={() => navigate(\`/${plural}/\${r.id}\`)}
                style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', padding: 0, font: 'inherit' }}
              >
                {r.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
`,
    written,
  );

  writeText(
    root,
    `routes/${plural}/[id]/page.tsx`,
    `import { useEffect, useState } from 'react';
import { useInvoke, useGuestParams, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: '${detailView}',
  title: '${Pascal}',
  route: '/${plural}/:id',
};

type Row = {
  id: string;
  name: string;
${rowTypeExtra}
};

export default function Page() {
  const invoke = useInvoke();
  const params = useGuestParams();
  const toast = useToast();
  const id = String(params['id'] ?? '');
  const [row, setRow] = useState<Row | null>(null);

  useEffect(() => {
    if (!id) return;
    void invoke('${getFn}', { id })
      .then((out) => setRow(out as Row))
      .catch((err) => toast(err instanceof Error ? err.message : String(err), 'error'));
  }, [id]);

  if (!row) {
    return (
      <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 24 }}>
        Loading…
      </div>
    );
  }

  return (
    <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 24, maxWidth: 640, margin: '0 auto' }}>
      <h1 style={{ fontSize: 28, margin: '0 0 8px' }}>{row.name}</h1>
      <p style={{ color: '#666' }}>
        <code>{row.id}</code>
      </p>
    </div>
  );
}
`,
    written,
  );

  if (withApi) {
    writeText(
      root,
      `api/v1/${plural}/route.ts`,
      `"use api-key";

import type { FunctionCtx } from '@meitheal/sdk';
import { createDbClient, type DbTableMeta } from '@meitheal/sdk';

${tablesConst}

export const metadata = {
  id: '${apiListId}',
  version: '1.0.0',
};

type ApiRequest = {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body?: unknown;
};

export async function GET(ctx: FunctionCtx, _req: ApiRequest) {
  const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
  const page = await db.${plural}.findMany({ limit: 50 });
  return { status: 200, body: { rows: page.rows } };
}

export async function POST(ctx: FunctionCtx, req: ApiRequest) {
  const body = (req.body ?? {}) as { name?: string };
  if (typeof body.name !== 'string' || body.name.trim().length === 0) {
    return { status: 400, body: { error: 'name is required' } };
  }
  const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const id = c?.randomUUID?.() ?? \`id-\${Date.now()}\`;
  const written = await db.${plural}.create({ id, name: body.name.trim()${extraFields.map((f) => `, ${f}: null`).join('')} });
  return { status: 201, body: written.row };
}
`,
      written,
    );

    writeText(
      root,
      `api/v1/${plural}/[id]/route.ts`,
      `"use api-key";

import type { FunctionCtx } from '@meitheal/sdk';
import { createDbClient, type DbTableMeta } from '@meitheal/sdk';

${tablesConst}

export const metadata = {
  id: '${apiOneId}',
  version: '1.0.0',
};

type ApiRequest = {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body?: unknown;
};

export async function GET(ctx: FunctionCtx, req: ApiRequest) {
  const id = req.params['id'];
  if (!id) return { status: 400, body: { error: 'id required' } };
  const db = createDbClient(ctx.db('${dbAlias}', '${schemaId}@1.0.0'), ${camelName}Tables);
  const row = await db.${plural}.findById(id);
  if (!row) return { status: 404, body: { error: 'not found' } };
  return { status: 200, body: row };
}
`,
      written,
    );
  }

  return { resource: name, plural, files: written };
}
