import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliIo } from '../src/cli/cli.js';
import { linkWorkspacePackages } from '../src/apps/app-scaffold.js';

export const RUNNER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MONOREPO_ROOT = join(RUNNER_ROOT, '..', '..');
export const TMP_ROOT = join(RUNNER_ROOT, 'test', '.tmp');

export function ensureTmpRoot(): void {
  mkdirSync(TMP_ROOT, { recursive: true });
}

export function cleanDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    cwd: () => cwd,
    env: {},
  };
  return { io, out, err, joined: () => out.join('') };
}

/** Prepare a scaffolded project so compiler extract/compile can resolve @meitheal/* packages. */
export function prepareScaffoldLinks(projectDir: string): void {
  linkWorkspacePackages(projectDir, MONOREPO_ROOT);
  const tsLink = join(projectDir, 'node_modules', 'typescript');
  const tsTarget = join(MONOREPO_ROOT, 'node_modules', 'typescript');
  if (!existsSync(tsLink) && existsSync(tsTarget)) {
    mkdirSync(dirname(tsLink), { recursive: true });
    try {
      symlinkSync(tsTarget, tsLink, 'dir');
    } catch {
      // ignore
    }
  }
}
