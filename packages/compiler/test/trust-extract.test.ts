import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  approveTrust,
  CompilerError,
  extractManifest,
  getNodePermissionInfo,
  isTrustApproval,
  resolveProject,
} from '../src/index.js';
import { makeTempProject, scaffoldMinimalApp } from './helpers.js';

describe('trust + extractManifest', () => {
  it('approveTrust returns a branded TrustApproval', async () => {
    const dir = makeTempProject('trust-brand');
    scaffoldMinimalApp(dir);
    const trust = await approveTrust({ projectDir: dir, reason: 'reviewed fixture' });
    expect(isTrustApproval(trust)).toBe(true);
    expect(trust.reason).toBe('reviewed fixture');
    expect(trust.sourceDigest.startsWith('sha256:')).toBe(true);
  });

  it('rejects empty trust reason', async () => {
    const dir = makeTempProject('trust-empty');
    scaffoldMinimalApp(dir);
    await expect(approveTrust({ projectDir: dir, reason: '  ' })).rejects.toBeInstanceOf(
      CompilerError,
    );
  });

  it('refuses extraction without TrustApproval', async () => {
    const dir = makeTempProject('trust-refuse');
    scaffoldMinimalApp(dir);
    const project = resolveProject(dir);
    await expect(
      extractManifest(project, { trusted: true as unknown as never }),
    ).rejects.toBeInstanceOf(CompilerError);
  });

  it('invalidates trust after source change', async () => {
    const dir = makeTempProject('trust-stale');
    scaffoldMinimalApp(dir);
    const trust = await approveTrust({ projectDir: dir, reason: 'initial review' });
    writeFileSync(join(dir, 'backend.ts'), 'export const x = 2;\n', 'utf8');
    const project = resolveProject(dir);
    await expect(extractManifest(project, { trusted: trust })).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'TRUST_STALE' })]),
    });
  });

  it('extracts manifest in a child process successfully', async () => {
    const dir = makeTempProject('extract-ok');
    scaffoldMinimalApp(dir);
    const project = resolveProject(dir);
    const trust = await approveTrust({ projectDir: dir, reason: 'ok extract' });
    const result = await extractManifest(project, { trusted: trust, timeoutMs: 60_000 });
    expect(result.manifest.id).toBe('fixture-notes');
    expect(result.manifest.provides.functions.length).toBe(1);
    expect(result.usedNodePermission).toBe(true);
  }, 60_000);

  it('does not expose secret env vars to app.ts', async () => {
    const dir = makeTempProject('extract-env');
    scaffoldMinimalApp(dir);
    writeFileSync(
      join(dir, 'app.ts'),
      `import { defineApp, defineFunction } from '@meitheal/manifest';
import { z } from 'zod';
const secret = process.env.PLATFORM_TEST_SECRET;
if (secret) {
  throw new Error('SECRET_LEAKED:' + secret);
}
const fn = defineFunction({
  id: 'notes.create',
  version: '1.0.0',
  input: z.object({ content: z.string() }),
  output: z.object({ id: z.string() }),
  access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }] },
  requires: [{ id: 'db' }],
  handler: async () => ({ id: '1' }),
});
export const app = defineApp({
  id: 'env-check',
  name: 'Env Check',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }],
  functions: [fn],
  grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
      'utf8',
    );
    process.env.PLATFORM_TEST_SECRET = 'super-secret-value';
    try {
      const project = resolveProject(dir);
      const trust = await approveTrust({ projectDir: dir, reason: 'env check' });
      const result = await extractManifest(project, { trusted: trust, timeoutMs: 60_000 });
      expect(result.manifest.id).toBe('env-check');
    } finally {
      delete process.env.PLATFORM_TEST_SECRET;
    }
  }, 60_000);

  it('times out a hung extractor', async () => {
    const dir = makeTempProject('extract-timeout');
    scaffoldMinimalApp(dir);
    // Async hang during module evaluation — avoids busy-spinning the CPU.
    writeFileSync(
      join(dir, 'app.ts'),
      `import { defineApp, defineFunction } from '@meitheal/manifest';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
await delay(3_600_000);
const fn = defineFunction({
  id: 'notes.create',
  version: '1.0.0',
  input: z.object({ content: z.string() }),
  output: z.object({ id: z.string() }),
  access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }] },
  requires: [{ id: 'db' }],
  handler: async () => ({ id: '1' }),
});
export const app = defineApp({
  id: 'hang',
  name: 'Hang',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }],
  functions: [fn],
  grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
      'utf8',
    );
    const project = resolveProject(dir);
    const trust = await approveTrust({ projectDir: dir, reason: 'timeout test' });
    await expect(
      extractManifest(project, { trusted: trust, timeoutMs: 1500 }),
    ).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
  }, 20_000);

  it('documents node permission support', () => {
    const info = getNodePermissionInfo();
    expect(info.supported).toBe(true);
    expect(info.notes.toLowerCase()).toContain('permission');
  });

  it('rejects ambiguous default vs named app export mismatch via missing brand', async () => {
    const dir = makeTempProject('bad-export');
    scaffoldMinimalApp(dir);
    writeFileSync(
      join(dir, 'app.ts'),
      `export default { id: 'not-an-app' };
export const app = { id: 'also-bad' };
`,
      'utf8',
    );
    const project = resolveProject(dir);
    const trust = await approveTrust({ projectDir: dir, reason: 'bad export' });
    await expect(extractManifest(project, { trusted: trust, timeoutMs: 30_000 })).rejects.toThrow();
  }, 40_000);
});
