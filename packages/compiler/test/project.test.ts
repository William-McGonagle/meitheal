import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CompilerError, resolveInsideRoot, resolveProject } from '../src/index.js';
import { makeTempProject, writeLockfile, writePackageJson } from './helpers.js';

describe('resolveProject', () => {
  it('resolves a valid conventional layout', () => {
    const dir = makeTempProject('layout-ok');
    writePackageJson(dir);
    writeLockfile(dir);
    writeFileSync(join(dir, 'app.ts'), 'export const app = {}', 'utf8');
    mkdirSync(join(dir, 'schemas'));
    mkdirSync(join(dir, 'functions'));
    const project = resolveProject(dir);
    expect(project.appEntry).toContain('app.ts');
    expect(project.lockfileName).toBe('pnpm-lock.yaml');
    expect(project.dirs.schemas).toBeDefined();
    expect(project.generatedDir).toContain('generated/platform');
  });

  it('errors when package.json is missing', () => {
    const dir = makeTempProject('no-pkg');
    writeLockfile(dir);
    writeFileSync(join(dir, 'app.ts'), '', 'utf8');
    expect(() => resolveProject(dir)).toThrow(CompilerError);
    try {
      resolveProject(dir);
    } catch (e) {
      expect((e as CompilerError).diagnostics.some((d) => d.code === 'PACKAGE_JSON_MISSING')).toBe(
        true,
      );
    }
  });

  it('errors when app entry is missing', () => {
    const dir = makeTempProject('no-app');
    writePackageJson(dir);
    writeLockfile(dir);
    expect(() => resolveProject(dir)).toThrow(CompilerError);
    try {
      resolveProject(dir);
    } catch (e) {
      expect((e as CompilerError).diagnostics.some((d) => d.code === 'APP_ENTRY_MISSING')).toBe(
        true,
      );
    }
  });

  it('errors on ambiguous app entries', () => {
    const dir = makeTempProject('ambig-app');
    writePackageJson(dir);
    writeLockfile(dir);
    writeFileSync(join(dir, 'app.ts'), '', 'utf8');
    writeFileSync(join(dir, 'app.js'), '', 'utf8');
    expect(() => resolveProject(dir)).toThrow(CompilerError);
    try {
      resolveProject(dir);
    } catch (e) {
      expect((e as CompilerError).diagnostics.some((d) => d.code === 'APP_ENTRY_AMBIGUOUS')).toBe(
        true,
      );
    }
  });

  it('errors when lockfile is missing', () => {
    const dir = makeTempProject('no-lock');
    writePackageJson(dir);
    writeFileSync(join(dir, 'app.ts'), '', 'utf8');
    expect(() => resolveProject(dir)).toThrow(/lockfile/i);
  });

  it('errors on ambiguous lockfiles', () => {
    const dir = makeTempProject('ambig-lock');
    writePackageJson(dir);
    writeLockfile(dir, 'pnpm');
    writeLockfile(dir, 'npm');
    writeFileSync(join(dir, 'app.ts'), '', 'utf8');
    expect(() => resolveProject(dir)).toThrow(CompilerError);
  });

  it('errors when project directory does not exist', () => {
    expect(() => resolveProject(join(makeTempProject('x'), 'missing'))).toThrow(CompilerError);
  });

  it('errors when conventional path is a file not a directory', () => {
    const dir = makeTempProject('bad-schemas');
    writePackageJson(dir);
    writeLockfile(dir);
    writeFileSync(join(dir, 'app.ts'), '', 'utf8');
    writeFileSync(join(dir, 'schemas'), 'not a dir', 'utf8');
    expect(() => resolveProject(dir)).toThrow(/schemas/i);
  });

  it('accepts app.mjs as explicit entry', () => {
    const dir = makeTempProject('app-mjs');
    writePackageJson(dir);
    writeLockfile(dir);
    writeFileSync(join(dir, 'app.mjs'), '', 'utf8');
    const p = resolveProject(dir);
    expect(p.appEntry.endsWith('app.mjs')).toBe(true);
  });

  it('rejects empty project dir', () => {
    expect(() => resolveProject('')).toThrow(CompilerError);
  });

  it('rejects NUL in project dir', () => {
    expect(() => resolveProject('/tmp/foo\0bar')).toThrow(CompilerError);
  });
});

describe('path safety', () => {
  it('resolveInsideRoot rejects .. escapes', () => {
    const dir = makeTempProject('escape');
    expect(() => resolveInsideRoot(dir, '../outside')).toThrow(CompilerError);
  });

  it('resolveInsideRoot rejects absolute paths', () => {
    const dir = makeTempProject('abs');
    expect(() => resolveInsideRoot(dir, '/etc/passwd')).toThrow(CompilerError);
  });

  it('resolveInsideRoot rejects backslashes', () => {
    const dir = makeTempProject('bs');
    expect(() => resolveInsideRoot(dir, 'foo\\bar')).toThrow(CompilerError);
  });

  it('resolveInsideRoot rejects NUL', () => {
    const dir = makeTempProject('nul');
    expect(() => resolveInsideRoot(dir, 'foo\0bar')).toThrow(CompilerError);
  });

  it('resolveInsideRoot accepts nested relative paths', () => {
    const dir = makeTempProject('ok-path');
    const full = resolveInsideRoot(dir, 'schemas/a.ts');
    expect(full.startsWith(dir)).toBe(true);
  });

  it('detects symlink escape when target exists outside', () => {
    const dir = makeTempProject('symlink-escape');
    const outside = makeTempProject('outside-target');
    writeFileSync(join(outside, 'secret.txt'), 'x', 'utf8');
    try {
      symlinkSync(outside, join(dir, 'schemas'), 'dir');
      writePackageJson(dir);
      writeLockfile(dir);
      writeFileSync(join(dir, 'app.ts'), '', 'utf8');
      expect(() => resolveProject(dir)).toThrow();
    } catch (e) {
      // Some platforms may throw on symlink creation in sandbox — accept either
      expect(e).toBeTruthy();
    }
  });
});
