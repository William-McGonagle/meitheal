/**
 * Shared helpers for Phase 10 remote-UI runner tests.
 */

import { mkdirSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createGrant, revokeGrant } from '@meitheal/adapter-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { writeAppProject as writeExecAppProject, MONOREPO_ROOT } from './exec-helpers.js';
import { httpCall } from './http-helpers.js';

export function writeUiAppProject(dir: string, files: Record<string, string>): void {
  writeExecAppProject(dir, {});
  // Replace package.json with ui deps
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'ui-fixture',
        version: '1.0.0',
        type: 'module',
        private: true,
        dependencies: {
          '@meitheal/manifest': 'workspace:*',
          '@meitheal/schema': 'workspace:*',
          '@meitheal/sdk': 'workspace:*',
          '@meitheal/ui': 'workspace:*',
          '@meitheal/ui-protocol': 'workspace:*',
          zod: '4.6.7',
        },
      },
      null,
      2,
    ),
  );
  for (const pkg of ['ui', 'ui-protocol'] as const) {
    const link = join(dir, 'node_modules', '@meitheal', pkg);
    const target = join(MONOREPO_ROOT, 'packages', pkg);
    if (!existsSync(link) && existsSync(target)) {
      mkdirSync(dirname(link), { recursive: true });
      try {
        symlinkSync(target, link, 'dir');
      } catch {
        /* ignore */
      }
    }
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

export async function browserSession(
  port: number,
  key: string,
  as?: string,
): Promise<{ cookie: string; csrf: string; userId: string; origin: string }> {
  const origin = `http://127.0.0.1:${port}`;
  const ex = await httpCall(port, 'POST', '/_admin/exchange', {
    headers: { authorization: `Bearer ${key}` },
    body: as ? { as } : {},
  });
  const userId = ex.body.data.userId as string;
  const login = await httpCall(port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code: ex.body.data.code },
  });
  const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
  const csrf = login.body.data.csrfToken as string;
  return { cookie, csrf, userId, origin };
}

export function apiHeaders(session: {
  cookie: string;
  csrf: string;
  origin: string;
}): Record<string, string> {
  return {
    cookie: session.cookie,
    origin: session.origin,
    'x-csrf-token': session.csrf,
  };
}

/** Strip viewer interface/* so a viewer cannot mount UI views. */
export function denyViewerInterfaces(db: DatabaseSync): void {
  try {
    revokeGrant(db, 'grant_builtin_viewer_interface');
  } catch {
    /* already revoked */
  }
}

export function grantUserInterfaceRead(db: DatabaseSync, userId: string, viewId: string): void {
  createGrant(db, {
    subjectKind: 'user',
    subjectId: userId,
    resource: `interface/${viewId}`,
    operations: ['read'],
    createdBy: 'usr_test',
  });
}

/** Fixture app source: form + table, invoke writes a note row. */
export const UI_FIXTURE_FILES: Record<string, string> = {
  'app.ts': `import { z } from 'zod';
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
        id: t.text({ id: 'fld_id' }),
        body: t.text({ id: 'fld_body' }),
      },
    }),
  },
});

const createNote = defineFunction({
  id: 'notes.create',
  version: '1.0.0',
  input: z.object({ id: z.string(), body: z.string() }),
  output: z.object({ id: z.string(), body: z.string(), ok: z.boolean() }),
  access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }] },
  requires: [{ id: 'db' }],
  handler: async () => ({ id: 'x', body: '', ok: true }),
});

const crashFn = defineFunction({
  id: 'notes.crash',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

export const app = defineApp({
  id: 'notes-ui',
  name: 'Notes UI',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  schemas: [notesSchema],
  functions: [createNote, crashFn],
  views: [{ id: 'notes.board', title: 'Notes Board', navLabel: 'Notes' }],
  grants: [
    { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
    { resource: 'function/notes.create', operations: ['invoke'] },
    { resource: 'function/notes.crash', operations: ['invoke'] },
    { resource: 'interface/notes.board', operations: ['read'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `import { z } from 'zod';
import {
  Box,
  Button,
  Form,
  Heading,
  Table,
  Text,
  TextInput,
  bind,
  createViewSession,
  defineView,
} from '@meitheal/ui';

const jsonBag = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

const board = defineView({
  id: 'notes.board',
  version: '1.0.0',
  initialState: {
    draft: '',
    status: 'idle',
    rows: [],
  },
  actions: {
    submit: {
      payload: jsonBag,
      handler: (state, payload) => {
        const draft = typeof payload['draft'] === 'string' ? payload['draft'] : state.draft;
        return {
          state: { ...state, draft, status: 'submitting' },
          effects: [
            {
              kind: 'invoke',
              contractId: 'notes.create',
              input: { id: 'n_' + String(state.rows.length + 1), body: draft },
              onResult: 'created',
            },
          ],
        };
      },
    },
    created: {
      payload: z.object({ id: z.string(), body: z.string(), ok: z.boolean() }),
      handler: (state, payload) => ({
        state: {
          ...state,
          draft: '',
          status: payload.ok ? 'saved' : 'error',
          rows: [...state.rows, { key: payload.id, body: payload.body }],
        },
        effects: [{ kind: 'toast', message: 'Note saved', tone: 'success' }],
      }),
    },
    boom: {
      payload: z.object({}).optional(),
      handler: () => {
        const proc = globalThis['process'];
        proc['exit'](99);
        return { state: { draft: '', status: 'idle', rows: [] } };
      },
    },
    huge: {
      payload: z.object({}).optional(),
      handler: (state) => {
        const rows = [];
        for (let i = 0; i < 500; i++) {
          rows.push({ key: 'r' + i, body: 'x'.repeat(200) });
        }
        return { state: { ...state, rows, status: 'huge' } };
      },
    },
  },
  render: (state) =>
    Box({
      id: 'root',
      children: [
        Heading({ id: 'h', content: 'Notes (' + state.status + ')' }),
        Form({
          id: 'form',
          onSubmit: { action: 'submit' },
          children: [
            TextInput({
              id: 'draft',
              ...bind('draft'),
              label: 'Draft',
              value: state.draft,
            }),
            Button({ id: 'save', label: 'Save', onClick: { action: 'submit' } }),
          ],
        }),
        Table({
          id: 'tbl',
          caption: 'Notes',
          columns: [{ key: 'body', header: 'Body' }],
          rowKey: 'key',
          rows: state.rows,
        }),
        Text({ id: 'hint', content: state.draft.length === 0 ? 'empty' : state.draft }),
        Button({ id: 'crash', label: 'Crash', onClick: { action: 'boom' } }),
        Button({ id: 'oversized', label: 'Huge', onClick: { action: 'huge' } }),
      ],
    }),
});

export { createViewSession };
export const views = { 'notes.board': board };

export const handlers = {
  'notes.create': async (ctx, input) => {
    await ctx.db('notes', 'notes.schema').execute({
      op: 'create',
      table: 'tbl_note',
      data: { fld_id: input.id, fld_body: input.body },
    });
    return { id: input.id, body: input.body, ok: true };
  },
  'notes.crash': async () => {
    const proc = globalThis['process'];
    proc['exit'](99);
    return { ok: false };
  },
};
`,
};

export const UI_FIXTURE_V2_FILES: Record<string, string> = {
  ...UI_FIXTURE_FILES,
  'app.ts': UI_FIXTURE_FILES['app.ts']!.replace("version: '1.0.0'", "version: '1.1.0'").replace(
    "title: 'Notes Board'",
    "title: 'Notes Board v2'",
  ),
  'backend.ts': UI_FIXTURE_FILES['backend.ts']!.replace(
    "content: 'Notes (' + state.status + ')'",
    "content: 'Notes v2 (' + state.status + ')'",
  ),
};
