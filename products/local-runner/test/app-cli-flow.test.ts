import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { runCli } from '../src/cli/cli.js';
import { scaffoldApp } from '../src/apps/app-scaffold.js';
import { TMP_ROOT, capture, cleanDir, ensureTmpRoot, prepareScaffoldLinks } from './app-helpers.js';

const SUITE = join(TMP_ROOT, 'flow-suite');
const PROJECT = join(SUITE, 'flow-app');

describe('platform app types/validate/build/inspect flow', () => {
  beforeAll(() => {
    ensureTmpRoot();
    cleanDir(SUITE);
    scaffoldApp({
      appId: 'flow-notes',
      directory: PROJECT,
      name: 'Flow Notes',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    prepareScaffoldLinks(PROJECT);
  }, 30_000);

  afterAll(() => {
    cleanDir(SUITE);
  });

  it('types without --trust exits 2', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'types', '--json'], commands, a.io)).toBe(2);
  });

  it('validate without --trust exits 2', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'validate', '--json'], commands, a.io)).toBe(2);
  });

  it('build without --trust exits 2', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'build', '--json'], commands, a.io)).toBe(2);
  });

  it('types --trust prints trust notice on stderr and generates files', async () => {
    const a = capture(PROJECT);
    const code = await runCli(['app', 'types', '--trust', '--json'], commands, a.io);
    expect(code).toBe(0);
    expect(a.err.join('')).toMatch(/Trust: will execute/);
    expect(a.err.join('')).toContain('app.ts');
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      data: { inputsDigest: string; files: string[]; lockDigest?: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.inputsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(parsed.data.lockDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(existsSync(join(PROJECT, 'generated', 'platform', 'index.ts'))).toBe(true);
    expect(parsed.data.files.length).toBeGreaterThan(0);
  }, 90_000);

  it('types --trust --check exits 0 when fresh', async () => {
    const a = capture(PROJECT);
    const code = await runCli(['app', 'types', '--trust', '--check', '--json'], commands, a.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(a.joined()) as { data: { stale: boolean } };
    expect(parsed.data.stale).toBe(false);
  }, 90_000);

  it('validate --trust succeeds after types', async () => {
    const a = capture(PROJECT);
    const code = await runCli(['app', 'validate', '--trust', '--json'], commands, a.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      data: { ok: boolean; appId: string; diagnostics: unknown[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.ok).toBe(true);
    expect(parsed.data.appId).toBe('flow-notes');
  }, 120_000);

  it('build --trust produces an artifact with digest', async () => {
    const a = capture(PROJECT);
    const code = await runCli(['app', 'build', '--trust', '--json'], commands, a.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      data: { digest: string; dir: string; files: Array<{ path: string; size: number }> };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(existsSync(join(parsed.data.dir, 'artifact.json'))).toBe(true);
    expect(parsed.data.files.some((f) => f.path === 'backend.js')).toBe(true);
    writeFileSync(join(SUITE, 'digest-1.txt'), parsed.data.digest, 'utf8');
    writeFileSync(join(SUITE, 'artifact-1.txt'), parsed.data.dir, 'utf8');
  }, 120_000);

  it('second build yields the same digest (determinism)', async () => {
    const a = capture(PROJECT);
    const code = await runCli(['app', 'build', '--trust', '--json'], commands, a.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(a.joined()) as { data: { digest: string; dir: string } };
    const first = readFileSync(join(SUITE, 'digest-1.txt'), 'utf8');
    expect(parsed.data.digest).toBe(first);
  }, 120_000);

  it('inspect verifies the artifact without executing app code', async () => {
    const artifactDir = readFileSync(join(SUITE, 'artifact-1.txt'), 'utf8');
    const a = capture(PROJECT);
    const code = await runCli(['app', 'inspect', artifactDir, '--json'], commands, a.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      data: { ok: boolean; digest: string; summary: { id: string } };
    };
    expect(parsed.data.ok).toBe(true);
    expect(parsed.data.summary.id).toBe('flow-notes');
    expect(parsed.data.digest).toMatch(/^sha256:/);
  }, 30_000);

  it('inspect missing dir fails', async () => {
    const a = capture(PROJECT);
    const code = await runCli(
      ['app', 'inspect', join(PROJECT, 'no-such-artifact'), '--json'],
      commands,
      a.io,
    );
    expect(code).toBe(1);
  });

  it('inspect without args is usage error', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'inspect'], commands, a.io)).toBe(2);
  });

  it('types --help documents --trust and --check', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'types', '--help'], commands, a.io)).toBe(0);
    expect(a.joined()).toContain('--trust');
    expect(a.joined()).toContain('--check');
  });

  it('build --help documents --out and --trust', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['app', 'build', '--help'], commands, a.io)).toBe(0);
    expect(a.joined()).toContain('--out');
    expect(a.joined()).toContain('--trust');
  });

  it('global help lists app commands', async () => {
    const a = capture(PROJECT);
    expect(await runCli(['help'], commands, a.io)).toBe(0);
    expect(a.joined()).toContain('app create');
    expect(a.joined()).toContain('app types');
    expect(a.joined()).toContain('app validate');
    expect(a.joined()).toContain('app build');
    expect(a.joined()).toContain('app inspect');
  });
});
