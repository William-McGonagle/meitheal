import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { runCli } from '../src/cli/cli.js';
import { scaffoldApp } from '../src/apps/app-scaffold.js';
import { TMP_ROOT, capture, cleanDir, ensureTmpRoot, prepareScaffoldLinks } from './app-helpers.js';

const SUITE = join(TMP_ROOT, 'stale-suite');
const PROJECT = join(SUITE, 'stale-app');

describe('platform app stale generated detection', () => {
  beforeAll(async () => {
    ensureTmpRoot();
    cleanDir(SUITE);
    scaffoldApp({
      appId: 'stale-notes',
      directory: PROJECT,
      name: 'Stale Notes',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    prepareScaffoldLinks(PROJECT);
    const a = capture(PROJECT);
    const code = await runCli(['app', 'types', '--trust', '--json'], commands, a.io);
    if (code !== 0) {
      throw new Error(`types setup failed: ${a.joined()}${a.err.join('')}`);
    }
  }, 120_000);

  afterAll(() => {
    cleanDir(SUITE);
  });

  it('types --check detects stale after schema edit', async () => {
    const schemaPath = join(PROJECT, 'schemas', 'notes.ts');
    const original = readFileSync(schemaPath, 'utf8');
    writeFileSync(
      schemaPath,
      original.replace(
        "content: t.text({ id: 'fld_content' })",
        "content: t.text({ id: 'fld_content' }),\n        tag: t.text({ id: 'fld_tag' }).nullable()",
      ),
      'utf8',
    );
    const a = capture(PROJECT);
    const code = await runCli(['app', 'types', '--trust', '--check', '--json'], commands, a.io);
    expect(code).toBe(1);
    const parsed = JSON.parse(a.joined()) as { ok: boolean; data: { stale: boolean } };
    expect(parsed.ok).toBe(false);
    expect(parsed.data.stale).toBe(true);
    // restore for subsequent tests
    writeFileSync(schemaPath, original, 'utf8');
  }, 90_000);

  it('build refuses when generated types are stale', async () => {
    // Corrupt a generated header digest
    const fnPath = join(PROJECT, 'generated', 'platform', 'functions.ts');
    const original = readFileSync(fnPath, 'utf8');
    writeFileSync(
      fnPath,
      original.replace(
        /inputsDigest: sha256:[0-9a-f]{64}/,
        'inputsDigest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      'utf8',
    );
    const a = capture(PROJECT);
    const code = await runCli(['app', 'build', '--trust', '--json'], commands, a.io);
    expect(code).toBe(1);
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.message).toMatch(/stale/i);
    writeFileSync(fnPath, original, 'utf8');
  }, 90_000);

  it('changing the lockfile invalidates inputs digest', async () => {
    const a0 = capture(PROJECT);
    expect(await runCli(['app', 'types', '--trust', '--json'], commands, a0.io)).toBe(0);
    const before = JSON.parse(a0.joined()) as {
      data: { inputsDigest: string; lockDigest: string };
    };

    const lockPath = join(PROJECT, 'pnpm-lock.yaml');
    writeFileSync(lockPath, `${readFileSync(lockPath, 'utf8')}\n# bump\n`, 'utf8');

    const a1 = capture(PROJECT);
    expect(await runCli(['app', 'types', '--trust', '--check', '--json'], commands, a1.io)).toBe(1);

    const a2 = capture(PROJECT);
    expect(await runCli(['app', 'types', '--trust', '--json'], commands, a2.io)).toBe(0);
    const after = JSON.parse(a2.joined()) as { data: { inputsDigest: string; lockDigest: string } };
    expect(after.data.lockDigest).not.toBe(before.data.lockDigest);
    expect(after.data.inputsDigest).not.toBe(before.data.inputsDigest);
  }, 120_000);

  it('validate reports GENERATED_STALE among diagnostics', async () => {
    const fnPath = join(PROJECT, 'generated', 'platform', 'index.ts');
    const original = readFileSync(fnPath, 'utf8');
    writeFileSync(
      fnPath,
      original.replace(
        /inputsDigest: sha256:[0-9a-f]{64}/,
        'inputsDigest: sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      ),
      'utf8',
    );
    const a = capture(PROJECT);
    const code = await runCli(['app', 'validate', '--trust', '--json'], commands, a.io);
    expect(code).toBe(1);
    const parsed = JSON.parse(a.joined()) as {
      data: { diagnostics: Array<{ code: string }> };
    };
    expect(parsed.data.diagnostics.some((d) => d.code === 'GENERATED_STALE')).toBe(true);
    writeFileSync(fnPath, original, 'utf8');
  }, 120_000);
});
