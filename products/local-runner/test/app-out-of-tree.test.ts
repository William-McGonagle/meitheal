import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { runCli } from '../src/cli/cli.js';
import { scaffoldApp } from '../src/apps/app-scaffold.js';
import { MONOREPO_ROOT, capture } from './app-helpers.js';

/** Default scaffold packs + optional protocol UI (manifest still depends on ui-protocol). */
const PACKAGES = [
  'contracts',
  'sdk',
  'manifest',
  'schema',
  'policy',
  'workflows',
  'guest',
  'ui-protocol',
  'ui',
] as const;

/** Packages that must never end up inside an app artifact (privileged / runner-side). */
const PRIVILEGED = /@meitheal\/(core|adapter-|local-runner|compiler|testkit|conformance|registry)/;

/**
 * The Phase 07 exit gate, minus the public registry: a project OUTSIDE the monorepo (a temp dir
 * with no workspace, no symlinks into the repo) installs only the packed SDK tarballs the way a
 * published install would, then runs `app types`, `validate` and `build`, twice, with the default
 * scaffold output (no hand-patched package.json).
 */
describe('out-of-tree scaffold with packed SDK tarballs', () => {
  const work = mkdtempSync(join(tmpdir(), 'platform-app-consumer-'));
  // Removing a real node_modules tree can exceed the default 10 s hook budget on a busy machine.
  afterAll(() => rmSync(work, { recursive: true, force: true }), 120_000);

  it('installs, generates types, validates and builds a reproducible artifact', async () => {
    const appDir = join(work, 'consumer-app');
    scaffoldApp({
      appId: 'outside-notes',
      directory: appDir,
      name: 'Outside Notes',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    const packs = join(appDir, '.platform', 'packs');
    mkdirSync(packs, { recursive: true });
    for (const pkg of PACKAGES) {
      execFileSync('pnpm', ['pack', '--pack-destination', packs], {
        cwd: join(MONOREPO_ROOT, 'packages', pkg),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    expect(readdirSync(packs).filter((f) => f.endsWith('.tgz'))).toHaveLength(PACKAGES.length);

    execFileSync(
      'pnpm',
      ['install', '--ignore-workspace', '--ignore-scripts', '--prefer-offline'],
      {
        cwd: appDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    expect(existsSync(join(appDir, 'node_modules', '@meitheal', 'sdk'))).toBe(true);
    // A real install, not links into the repository.
    expect(
      readFileSync(join(appDir, 'node_modules', '@meitheal', 'manifest', 'package.json'), 'utf8'),
    ).toContain('"@meitheal/manifest"');

    const run = async (args: string[]) => {
      const c = capture(appDir);
      const code = await runCli(['app', ...args, '--json', '--trust'], commands, c.io);
      return { code, out: c.joined(), err: c.err.join('') };
    };
    const types = await run(['types']);
    expect(types.code, types.err + types.out).toBe(0);
    const validate = await run(['validate']);
    expect(validate.code, validate.err + validate.out).toBe(0);
    const build1 = await run(['build']);
    expect(build1.code, build1.err + build1.out).toBe(0);
    const build2 = await run(['build']);
    expect(build2.code, build2.err + build2.out).toBe(0);

    const digest = (text: string): string =>
      (JSON.stringify(JSON.parse(text)).match(/sha256:[0-9a-f]{64}/) ?? [''])[0];
    expect(digest(build1.out)).toMatch(/^sha256:/);
    expect(digest(build2.out)).toBe(digest(build1.out)); // reproducible

    const buildRoot = join(appDir, '.platform-build');
    const artifactDir = join(buildRoot, readdirSync(buildRoot)[0] ?? '');
    const backend = readFileSync(join(artifactDir, 'backend.js'), 'utf8');
    expect(backend).not.toMatch(PRIVILEGED);
    const manifestText = readFileSync(join(artifactDir, 'artifact.json'), 'utf8');
    expect(manifestText).not.toMatch(PRIVILEGED);
    expect(manifestText).not.toContain(work); // no absolute paths in the artifact

    const inspect = await runCli(
      ['app', 'inspect', artifactDir, '--json'],
      commands,
      capture(appDir).io,
    );
    expect(inspect).toBe(0);
  }, 240_000);
});
