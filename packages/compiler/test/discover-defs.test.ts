import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CompilerError,
  discoverDefinitionFiles,
  loadDiscoveredDefinitions,
  resolveProject,
} from '../src/index.js';
import { makeTempProject, scaffoldMinimalApp } from './helpers.js';

function put(dir: string, rel: string, text: string): void {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

const PING_FN = (id: string, header = ''): string => `${header}
import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
export const fn = defineFunction({
  id: '${id}',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  handler: () => ({ ok: true }),
});
`;

describe('discoverDefinitionFiles', () => {
  it('lists schemas/functions/interfaces/events/workflows sources and skips tests, dotfiles, d.ts, node_modules', () => {
    const dir = makeTempProject('defs-list');
    scaffoldMinimalApp(dir);
    put(dir, 'functions/a.ts', 'export {};');
    put(dir, 'functions/nested/b.mjs', 'export {};');
    put(dir, 'functions/a.test.ts', 'export {};');
    put(dir, 'functions/a.spec.ts', 'export {};');
    put(dir, 'functions/__tests__/c.ts', 'export {};');
    put(dir, 'functions/.hidden.ts', 'export {};');
    put(dir, 'functions/types.d.ts', 'export {};');
    put(dir, 'functions/readme.md', '# x');
    put(dir, 'functions/node_modules/x/index.js', 'export {};');
    put(dir, 'schemas/s.ts', 'export {};');
    put(dir, 'interfaces/i.tsx', 'export {};');
    put(dir, 'events/e.ts', 'export {};');
    put(dir, 'workflows/w.ts', 'export {};');
    const found = discoverDefinitionFiles(resolveProject(dir));
    expect(found.functions.map((f) => f.relPath)).toEqual([
      'functions/a.ts',
      'functions/nested/b.mjs',
    ]);
    expect(found.schemas.map((f) => f.relPath)).toEqual(['schemas/s.ts']);
    expect(found.interfaces.map((f) => f.relPath)).toEqual(['interfaces/i.tsx']);
    expect(found.events.map((f) => f.relPath)).toEqual(['events/e.ts']);
    expect(found.workflows.map((f) => f.relPath)).toEqual(['workflows/w.ts']);
  });

  it('returns empty lists when directories are absent', () => {
    const dir = makeTempProject('defs-none');
    scaffoldMinimalApp(dir);
    const found = discoverDefinitionFiles(resolveProject(dir));
    expect(found).toEqual({
      schemas: [],
      functions: [],
      interfaces: [],
      events: [],
      workflows: [],
    });
  });
});

describe('loadDiscoveredDefinitions', () => {
  it('collects only branded exports and ignores helpers', async () => {
    const dir = makeTempProject('defs-load');
    scaffoldMinimalApp(dir);
    put(dir, 'functions/ping.ts', PING_FN('pub.ping'));
    put(dir, 'functions/helper.ts', 'export const notADef = { __brand: "Nope", id: "x" };\n');
    put(
      dir,
      'schemas/things.ts',
      `import { defineSchema, table, t } from '@meitheal/schema';
export const things = defineSchema({
  id: 'things.schema',
  version: '1.0.0',
  tables: {
    things: table('things', {
      id: 'tbl_thing',
      primaryKey: ['fld_id'],
      fields: { id: t.uuid({ id: 'fld_id' }).unique().default('uuid') },
    }),
  },
});
export const notASchema = { id: 'x' };
`,
    );
    put(
      dir,
      'interfaces/surface.ts',
      `import { defineInterface } from '@meitheal/manifest';
export const surface = defineInterface({
  id: 'things.surface',
  version: '1.0.0',
  kind: 'surface-slot',
  surfaceSlots: ['toolbar'],
});
`,
    );
    const defs = await loadDiscoveredDefinitions(resolveProject(dir));
    expect(defs.functions.map((f) => f.definition.id)).toEqual(['pub.ping']);
    expect(defs.functions[0]).toMatchObject({ exportName: 'fn', authMode: 'session' });
    expect(defs.schemas.map((s) => s.definition.id)).toEqual(['things.schema']);
    expect(defs.interfaces.map((i) => i.definition.id)).toEqual(['things.surface']);
    expect(defs.functions[0]!.file.relPath).toBe('functions/ping.ts');
  });

  it('attaches directive auth mode to functions (default session)', async () => {
    const dir = makeTempProject('defs-auth');
    scaffoldMinimalApp(dir);
    put(dir, 'functions/open.ts', PING_FN('pub.open', '"use no-auth";'));
    put(dir, 'functions/keyed.ts', PING_FN('pub.keyed', "'use api-key';"));
    put(dir, 'functions/plain.ts', PING_FN('pub.plain'));
    put(dir, 'functions/late.ts', PING_FN('pub.late', '// c\n"use strict";\n"use no-auth";'));
    const defs = await loadDiscoveredDefinitions(resolveProject(dir));
    const modes = Object.fromEntries(defs.functions.map((f) => [f.definition.id, f.authMode]));
    expect(modes).toEqual({
      'pub.open': 'none',
      'pub.keyed': 'api-key',
      'pub.plain': 'session',
      'pub.late': 'none',
    });
  });

  it('falls back to defineFunction({ auth }) when there is no directive; directive wins over it', async () => {
    const dir = makeTempProject('defs-auth-prec');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'functions/a.ts',
      PING_FN('pub.a').replace(
        'access: { grants: [] },',
        "access: { grants: [] },\n  auth: 'api-key',",
      ),
    );
    put(
      dir,
      'functions/b.ts',
      PING_FN('pub.b', '"use no-auth";').replace(
        'access: { grants: [] },',
        "access: { grants: [] },\n  auth: 'api-key',",
      ),
    );
    const defs = await loadDiscoveredDefinitions(resolveProject(dir));
    const modes = Object.fromEntries(defs.functions.map((f) => [f.definition.id, f.authMode]));
    expect(modes).toEqual({ 'pub.a': 'api-key', 'pub.b': 'none' });
  });

  it('collects several functions from one file and dedupes default+named exports', async () => {
    const dir = makeTempProject('defs-multi');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'functions/many.ts',
      `${PING_FN('pub.one')}
export const second = defineFunction({
  id: 'pub.two',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({}),
  access: { grants: [] },
  handler: () => ({}),
});
export default second;
`,
    );
    const defs = await loadDiscoveredDefinitions(resolveProject(dir));
    expect(defs.functions.map((f) => f.definition.id).sort()).toEqual(['pub.one', 'pub.two']);
  });

  it('rejects duplicate ids across files', async () => {
    const dir = makeTempProject('defs-dupe');
    scaffoldMinimalApp(dir);
    put(dir, 'functions/a.ts', PING_FN('pub.same'));
    put(dir, 'functions/b.ts', PING_FN('pub.same'));
    await expect(loadDiscoveredDefinitions(resolveProject(dir))).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'DISCOVERED_DUPLICATE_ID' })],
    });
  });

  it('surfaces bundle failures with a diagnostic', async () => {
    const dir = makeTempProject('defs-bad');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'functions/bad.ts',
      "import { nope } from './does-not-exist.js';\nexport const x = nope;\n",
    );
    const err = await loadDiscoveredDefinitions(resolveProject(dir)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompilerError);
    expect((err as CompilerError).diagnostics[0]?.code).toBe('DISCOVER_DEFS_BUNDLE');
  });

  it('discovers events and wraps WorkflowDefinition exports', async () => {
    const dir = makeTempProject('defs-events-wf');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'events/paid.ts',
      `import { z } from 'zod';
import { defineEvent } from '@meitheal/manifest';
export const paid = defineEvent({
  id: 'demo.paid',
  version: '1.0.0',
  payload: z.object({ id: z.string() }),
});
`,
    );
    put(
      dir,
      'workflows/followup.ts',
      `import { defineWorkflow } from '@meitheal/workflows';
export const followup = defineWorkflow({
  id: 'demo.followup',
  version: '1.0.0',
  triggers: [{ kind: 'manual' }],
  entry: 'done',
  steps: { done: { name: 'Done', kind: 'end' } },
});
`,
    );
    const defs = await loadDiscoveredDefinitions(resolveProject(dir));
    expect(defs.events.map((e) => e.definition.id)).toEqual(['demo.paid']);
    expect(defs.workflows).toHaveLength(1);
    expect(defs.workflows[0]!.definition.id).toBe('demo.followup');
    expect(defs.workflows[0]!.definition.__brand).toBe('WorkflowRefDefinition');
    expect(defs.workflows[0]!.definition.workflow).toBeDefined();
  });
});
