import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { runCli } from '../src/cli/cli.js';
import {
  PINNED_PACKAGE_VERSIONS,
  parseAppId,
  scaffoldApp,
  resolveSdkSource,
} from '../src/apps/app-scaffold.js';
import { TMP_ROOT, capture, cleanDir, ensureTmpRoot } from './app-helpers.js';

const SUITE = join(TMP_ROOT, 'scaffold-suite');

describe('platform app create / scaffold', () => {
  beforeAll(() => {
    ensureTmpRoot();
    cleanDir(SUITE);
    mkdirSync(SUITE, { recursive: true });
  });
  afterAll(() => {
    cleanDir(SUITE);
  });

  it('scaffolds required files and conventional dirs', async () => {
    const cwd = SUITE;
    const dir = join(cwd, 'scaffold-basic');
    const a = capture(cwd);
    const code = await runCli(
      ['app', 'create', 'customer-notes', '--directory', dir, '--name', 'Customer Notes'],
      commands,
      a.io,
    );
    expect(code).toBe(0);
    for (const rel of [
      'app.ts',
      'backend.ts',
      'package.json',
      'tsconfig.json',
      'pnpm-lock.yaml',
      'README.md',
      'AGENTS.md',
      '.gitignore',
      'schemas/notes.ts',
      'functions/create-note.ts',
      'routes/notes/page.tsx',
      'tests/example.test.ts',
      'interfaces/.gitkeep',
      'events/.gitkeep',
      'workflows/.gitkeep',
      'migrations/.gitkeep',
      '.platform/scaffold.json',
    ]) {
      expect(existsSync(join(dir, rel)), rel).toBe(true);
    }
  });

  it('pins SDK/manifest versions to monorepo package versions', () => {
    const dir = join(SUITE, 'scaffold-pins');
    scaffoldApp({
      appId: 'pin-demo',
      directory: dir,
      name: 'Pin Demo',
      sdkSource: { kind: 'registry', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@meitheal/sdk']).toBe(PINNED_PACKAGE_VERSIONS['@meitheal/sdk']);
    expect(pkg.dependencies['@meitheal/manifest']).toBe(
      PINNED_PACKAGE_VERSIONS['@meitheal/manifest'],
    );
    expect(pkg.dependencies['@meitheal/contracts']).toBe(
      PINNED_PACKAGE_VERSIONS['@meitheal/contracts'],
    );
    expect(pkg.dependencies.zod).toBe(PINNED_PACKAGE_VERSIONS.zod);
  });

  it('default sdk-source uses file: packs paths', () => {
    const dir = join(SUITE, 'scaffold-packs');
    scaffoldApp({
      appId: 'packs-demo',
      directory: dir,
      name: 'Packs',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      platform: { sdkSource: string };
    };
    expect(pkg.platform.sdkSource).toBe('packs');
    expect(pkg.dependencies['@meitheal/sdk']).toContain('file:./.platform/packs/');
    expect(pkg.dependencies['@meitheal/sdk']).toContain('meitheal-sdk-0.0.0.tgz');
  });

  it('records registry sdk-source choice', async () => {
    const dir = join(SUITE, 'scaffold-registry');
    const a = capture(SUITE);
    expect(
      await runCli(
        ['app', 'create', 'reg-demo', '--directory', dir, '--sdk-source', 'registry', '--json'],
        commands,
        a.io,
      ),
    ).toBe(0);
    const parsed = JSON.parse(a.joined()) as {
      ok: boolean;
      data: { sdkSource: { kind: string } };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.sdkSource.kind).toBe('registry');
    const meta = JSON.parse(readFileSync(join(dir, '.platform/scaffold.json'), 'utf8')) as {
      sdkSource: { kind: string };
    };
    expect(meta.sdkSource.kind).toBe('registry');
  });

  it('AGENTS.md mentions real commands', () => {
    const dir = join(SUITE, 'scaffold-agents');
    scaffoldApp({
      appId: 'agents-demo',
      directory: dir,
      name: 'Agents',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('platform app types');
    expect(agents).toContain('platform app validate');
    expect(agents).toContain('platform app build');
    expect(agents).toContain('platform app inspect');
    expect(agents).toContain('--trust');
    expect(agents).toContain('Node built-ins');
  });

  it('README mentions types/validate/build', () => {
    const dir = join(SUITE, 'scaffold-readme');
    scaffoldApp({
      appId: 'readme-demo',
      directory: dir,
      name: 'Readme',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(readme).toContain('platform app types');
    expect(readme).toContain('platform app validate');
    expect(readme).toContain('platform app build');
  });

  it('app.ts embeds the app id', () => {
    const dir = join(SUITE, 'scaffold-appid');
    scaffoldApp({
      appId: 'embed-id',
      directory: dir,
      name: 'Embed',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    expect(readFileSync(join(dir, 'app.ts'), 'utf8')).toContain("id: 'embed-id'");
  });

  it('refuses to overwrite a non-empty directory', async () => {
    const dir = join(SUITE, 'scaffold-nonempty');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep.txt'), 'x', 'utf8');
    const a = capture(SUITE);
    const code = await runCli(
      ['app', 'create', 'nonempty-app', '--directory', dir, '--json'],
      commands,
      a.io,
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(a.joined()) as { ok: boolean; error: { code: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('CONFLICT');
  });

  it('rejects bad app ids (usage exit 2)', async () => {
    const cases = ['BadId', 'UPPER', '_x', '1bad', 'has space', ''];
    for (const id of cases) {
      if (id === '') continue;
      const a = capture(SUITE);
      const code = await runCli(
        ['app', 'create', id, '--directory', join(SUITE, `bad-${id}`)],
        commands,
        a.io,
      );
      expect(code, id).toBe(2);
    }
  });

  it('parseAppId accepts dotted slugs', () => {
    expect(parseAppId('customer-notes')).toBe('customer-notes');
    expect(parseAppId('acme.notes')).toBe('acme.notes');
  });

  it('rejects path traversal in --directory', async () => {
    const a = capture(SUITE);
    const code = await runCli(
      ['app', 'create', 'trav-app', '--directory', '../outside-fada'],
      commands,
      a.io,
    );
    expect(code).toBe(2);
  });

  it('rejects NUL in directory', async () => {
    const a = capture(SUITE);
    const code = await runCli(
      ['app', 'create', 'nul-app', '--directory', 'foo\0bar'],
      commands,
      a.io,
    );
    expect(code).toBe(2);
  });

  it('create without id is usage error', async () => {
    const a = capture(SUITE);
    expect(await runCli(['app', 'create'], commands, a.io)).toBe(2);
  });

  it('create --help shows usage', async () => {
    const a = capture(SUITE);
    expect(await runCli(['app', 'create', '--help'], commands, a.io)).toBe(0);
    expect(a.joined()).toContain('platform app create');
  });

  it('resolveSdkSource packs and registry', () => {
    expect(resolveSdkSource(undefined, SUITE).kind).toBe('packs');
    expect(resolveSdkSource('registry', SUITE).kind).toBe('registry');
  });

  it('resolveSdkSource path requires a directory', () => {
    expect(() => resolveSdkSource(join(SUITE, 'missing-sdk-src'), SUITE)).toThrow(
      /not a directory/,
    );
  });

  it('tsconfig is strict with exactOptionalPropertyTypes', () => {
    const dir = join(SUITE, 'scaffold-tsconfig');
    scaffoldApp({
      appId: 'ts-demo',
      directory: dir,
      name: 'TS',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const ts = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8')) as {
      compilerOptions: Record<string, unknown>;
    };
    expect(ts.compilerOptions.strict).toBe(true);
    expect(ts.compilerOptions.exactOptionalPropertyTypes).toBe(true);
    expect(ts.compilerOptions.noUncheckedIndexedAccess).toBe(true);
    expect(ts.compilerOptions.verbatimModuleSyntax).toBe(true);
  });

  it('package.json records platform.appId', () => {
    const dir = join(SUITE, 'scaffold-meta');
    scaffoldApp({
      appId: 'meta-app',
      directory: dir,
      name: 'Meta',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      platform: { appId: string };
    };
    expect(pkg.platform.appId).toBe('meta-app');
  });

  it('lockfile is written so resolveProject can succeed', () => {
    const dir = join(SUITE, 'scaffold-lock');
    scaffoldApp({
      appId: 'lock-app',
      directory: dir,
      name: 'Lock',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    expect(existsSync(join(dir, 'pnpm-lock.yaml'))).toBe(true);
  });

  it('json create output includes file list', async () => {
    const dir = join(SUITE, 'scaffold-json');
    const a = capture(SUITE);
    expect(
      await runCli(['app', 'create', 'json-app', '--directory', dir, '--json'], commands, a.io),
    ).toBe(0);
    const parsed = JSON.parse(a.joined()) as { data: { files: string[] } };
    expect(parsed.data.files.length).toBeGreaterThan(10);
    expect(parsed.data.files).toContain('app.ts');
  });
});
