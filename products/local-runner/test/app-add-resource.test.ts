import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { runCli } from '../src/cli/cli.js';
import { scaffoldApp } from '../src/apps/app-scaffold.js';
import { addResource, resolveProjectAppId } from '../src/apps/app-add-resource.js';
import { TMP_ROOT, capture, cleanDir, ensureTmpRoot } from './app-helpers.js';

const SUITE = join(TMP_ROOT, 'add-resource-suite');

describe('platform app add resource', () => {
  beforeAll(() => {
    ensureTmpRoot();
    cleanDir(SUITE);
    mkdirSync(SUITE, { recursive: true });
  });
  afterAll(() => {
    cleanDir(SUITE);
  });

  it('generates schema, functions, pages, and API routes', () => {
    const dir = join(SUITE, 'widgets-app');
    scaffoldApp({
      appId: 'acme',
      directory: dir,
      name: 'Acme',
      sdkSource: { kind: 'registry', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    expect(resolveProjectAppId(dir)).toBe('acme');
    const result = addResource({
      projectDir: dir,
      appId: 'acme',
      name: 'widget',
      database: 'acme',
      fields: ['sku'],
    });
    expect(result.plural).toBe('widgets');
    for (const rel of [
      'schemas/widgets.ts',
      'functions/list-widgets.ts',
      'functions/get-widget.ts',
      'functions/create-widget.ts',
      'routes/widgets/page.tsx',
      'routes/widgets/[id]/page.tsx',
      'api/v1/widgets/route.ts',
      'api/v1/widgets/[id]/route.ts',
    ]) {
      expect(existsSync(join(dir, rel)), rel).toBe(true);
    }
    const schema = readFileSync(join(dir, 'schemas/widgets.ts'), 'utf8');
    expect(schema).toContain("id: 'acme.widgets'");
    expect(schema).toContain('sku:');
    const api = readFileSync(join(dir, 'api/v1/widgets/route.ts'), 'utf8');
    expect(api.startsWith('"use api-key"')).toBe(true);
    const list = readFileSync(join(dir, 'functions/list-widgets.ts'), 'utf8');
    expect(list).toContain('createDbClient');
    expect(list).toContain("id: 'acme.widgets.list'");
  });

  it('refuses overwrite and supports --no-api via CLI', async () => {
    const dir = join(SUITE, 'cli-app');
    scaffoldApp({
      appId: 'shop',
      directory: dir,
      name: 'Shop',
      sdkSource: { kind: 'registry', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const a = capture(dir);
    expect(
      await runCli(
        [
          'app',
          'add',
          'resource',
          'product',
          '--database',
          'shop',
          '--fields',
          'price',
          '--no-api',
        ],
        commands,
        a.io,
      ),
    ).toBe(0);
    expect(existsSync(join(dir, 'schemas/products.ts'))).toBe(true);
    expect(existsSync(join(dir, 'api/v1/products/route.ts'))).toBe(false);
    const b = capture(dir);
    expect(await runCli(['app', 'add', 'resource', 'product'], commands, b.io)).toBe(1);
  });

  it('app create --link requires --trust', async () => {
    const cwd = SUITE;
    const a = capture(cwd);
    const code = await runCli(
      ['app', 'create', 'link-need-trust', '--directory', join(cwd, 'need-trust'), '--link'],
      commands,
      a.io,
    );
    expect(code).toBe(2);
  });
});
