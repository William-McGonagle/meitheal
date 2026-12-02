import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensurePrivateDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../src/fs-utils.js';
import { workspacePaths } from '../src/paths.js';
import { initWorkspace } from '../src/workspace.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) {
    const d = temps.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('portability helpers (17.01)', () => {
  it('uses path.join so workspace paths tolerate OS separators', () => {
    const root = join(tmpdir(), 'ws-port');
    const paths = workspacePaths(root);
    expect(paths.stateDir).toBe(join(root, '.platform'));
    expect(paths.controlDb.includes(sep)).toBe(true);
    expect(
      paths.artifactsDir.endsWith(join('.platform', 'artifacts')) ||
        paths.artifactsDir.includes(`${sep}artifacts`),
    ).toBe(true);
  });

  it('ensurePrivateDir / chmod are best-effort on Windows and strict on POSIX', () => {
    const dir = mkdtempSync(join(tmpdir(), 'priv-'));
    temps.push(dir);
    const nested = join(dir, 'secret');
    ensurePrivateDir(nested);
    expect(existsSync(nested)).toBe(true);
    if (process.platform === 'win32') {
      // Modes are not meaningful; ensurePrivateDir must not throw.
      expect(() => chmodSync(nested, PRIVATE_DIR_MODE)).not.toThrow();
    } else {
      expect(statSync(nested).mode & 0o777).toBe(PRIVATE_DIR_MODE);
      const file = join(nested, 'f');
      writeFileSync(file, 'x', { mode: PRIVATE_FILE_MODE });
      chmodSync(file, PRIVATE_FILE_MODE);
      expect(statSync(file).mode & 0o777).toBe(PRIVATE_FILE_MODE);
    }
  });

  it('initWorkspace skips failing the suite on win32 when POSIX modes differ', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-init-port-'));
    temps.push(dir);
    const root = join(dir, 'acme');
    const { workspace } = initWorkspace(root, { name: 'port' });
    expect(workspace.file.workspaceId).toMatch(/^ws_/);
    const p = workspacePaths(root);
    if (process.platform !== 'win32') {
      expect(statSync(p.stateDir).mode & 0o777).toBe(0o700);
      expect(statSync(p.controlDb).mode & 0o777).toBe(0o600);
    } else {
      expect(existsSync(p.controlDb)).toBe(true);
    }
  });

  it('documents that node:sqlite must be importable on supported Node', async () => {
    const mod = await import('node:sqlite');
    expect(typeof mod.DatabaseSync).toBe('function');
  });
});
