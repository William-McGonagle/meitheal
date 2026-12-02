/**
 * Regression: browsers omit Origin on same-origin GET /api/ui/views.
 * The shell previously swallowed a 403 and hid all remote app nav entries.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';
import { buildFixtureArtifact, makeTmpDir, MONOREPO_ROOT } from './exec-helpers.js';
import { apiHeaders, browserSession } from './ui-helpers.js';
import { linkWorkspacePackages } from '../src/apps/app-scaffold.js';

const T = 90_000;
const dirs: string[] = [];
let root = '';
let key = '';
let runner: RunningRunner;
let artifactDir = '';

afterAll(async () => {
  if (runner) await runner.stop('cleanup').catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, T);

beforeAll(async () => {
  root = makeTmpDir('ui-views-origin');
  dirs.push(root);
  initWorkspace(root, { name: 'ui-views-origin' });
  const shell = join(root, '_shell');
  mkdirSync(shell, { recursive: true });
  writeFileSync(join(shell, 'index.html'), '<!doctype html><title>t</title>');

  const src = join(MONOREPO_ROOT, 'products/local-runner/test/fixtures', 'crm');
  const project = makeTmpDir('crm-mini');
  dirs.push(project);
  cpSync(src, project, {
    recursive: true,
    filter: (p) => !p.includes('/node_modules') && !p.includes('/.platform'),
  });
  writeFileSync(join(project, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  linkWorkspacePackages(project, MONOREPO_ROOT);
  artifactDir = (await buildFixtureArtifact(project)).dir;

  runner = await startRunner({
    root,
    testMode: true,
    port: 0,
    shellDir: shell,
    shutdownGraceMs: 500,
  });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();

  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(
    ['database', 'create', 'crm', '--workspace', root, '--json'],
    commands,
    {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      cwd: () => root,
      env: {},
    },
  );
  expect(code, err.join('')).toBe(0);

  out.length = 0;
  err.length = 0;
  const install = await runCli(
    [
      'app',
      'install',
      artifactDir,
      '--approve-all-requested-grants',
      '--approve-all-proposed-schemas',
      '--workspace',
      root,
      '--json',
    ],
    commands,
    {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      cwd: () => root,
      env: {},
    },
  );
  expect(install, err.join('') + out.join('')).toBe(0);
}, T);

describe('GET /api/ui/views without Origin', () => {
  it(
    'returns views when Origin is omitted (browser same-origin GET)',
    async () => {
      const session = await browserSession(runner.port, key);
      const withOrigin = await httpCall(runner.port, 'GET', '/api/ui/views', {
        headers: apiHeaders(session),
      });
      expect(withOrigin.status).toBe(200);
      expect(withOrigin.body.data.views.length).toBeGreaterThan(0);

      const noOrigin = await httpCall(runner.port, 'GET', '/api/ui/views', {
        headers: {
          cookie: session.cookie,
          'x-csrf-token': session.csrf,
          // deliberately no origin
        },
      });
      expect(noOrigin.status, JSON.stringify(noOrigin.body)).toBe(200);
      expect(noOrigin.body.data.views).toEqual(withOrigin.body.data.views);

      const foreign = await httpCall(runner.port, 'GET', '/api/ui/views', {
        headers: {
          cookie: session.cookie,
          'x-csrf-token': session.csrf,
          origin: 'http://evil.example',
        },
      });
      expect(foreign.status).toBe(403);
    },
    T,
  );
});
