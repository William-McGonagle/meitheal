import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@meitheal/adapter-sqlite';
import {
  acquireRunnerLock,
  atomicWriteFile,
  discoverWorkspaceRoot,
  initWorkspace,
  readRunnerInfo,
  readWorkspace,
  resolveWorkspaceRoot,
  workspacePaths,
  workspaceStatus,
} from '../src/index.js';

let dir: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ws-'));
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

describe('atomicWriteFile', () => {
  it('replaces content completely and leaves no temp files', () => {
    const p = join(dir, 'f.json');
    atomicWriteFile(p, 'one');
    atomicWriteFile(p, 'two');
    expect(readFileSync(p, 'utf8')).toBe('two');
    expect(readdirSync(dir).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
  });
});

describe('initWorkspace', () => {
  it('creates the documented layout with private state and a migrated control DB', () => {
    const root = join(dir, 'acme');
    const { workspace, recovered } = initWorkspace(root, { name: 'Acme' });
    expect(recovered).toBe(false);
    const p = workspacePaths(root);
    for (const f of [
      p.workspaceFile,
      p.lockFile,
      p.controlDb,
      p.stateDir,
      p.databasesDir,
      p.artifactsDir,
      p.filesDir,
      p.stagingDir,
      p.logsDir,
      p.backupsDir,
      p.runDir,
      p.generatedDir,
      p.appsDir,
    ]) {
      expect(existsSync(f), f).toBe(true);
    }
    expect(existsSync(p.initMarker)).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(p.stateDir).mode & 0o077).toBe(0);
      expect(statSync(p.controlDb).mode & 0o077).toBe(0);
    }
    expect(readFileSync(join(p.stateDir, '.gitignore'), 'utf8')).toBe('*\n');
    expect(workspace.file).toMatchObject({ formatVersion: 1, name: 'Acme' });
    expect(workspace.file.workspaceId).toMatch(/^ws_/);

    const db = openDatabase(p.controlDb, { readOnly: true });
    expect(
      db
        .prepare('SELECT workspace_id, environment_id, format_version FROM workspace_metadata')
        .get(),
    ).toMatchObject({
      workspace_id: workspace.file.workspaceId,
      environment_id: workspace.file.environmentId,
      format_version: 1,
    });
    db.close();
    expect(JSON.parse(readFileSync(p.lockFile, 'utf8'))).toMatchObject({
      formatVersion: 1,
      apps: {},
      schemas: {},
      interfaces: {},
    });
  });

  it('refuses to re-initialize and never overwrites', () => {
    const root = join(dir, 'acme');
    const first = initWorkspace(root).workspace.file.workspaceId;
    expect(() => initWorkspace(root)).toThrowError(/already initialized/);
    expect(readWorkspace(root).file.workspaceId).toBe(first);
  });

  it('gives independent directories independent identities', () => {
    const a = initWorkspace(join(dir, 'a')).workspace.file;
    const b = initWorkspace(join(dir, 'b')).workspace.file;
    expect(a.workspaceId).not.toBe(b.workspaceId);
    expect(a.environmentId).not.toBe(b.environmentId);
  });

  it('recovers an init interrupted before the commit point, keeping the same identity', () => {
    const root = join(dir, 'acme');
    const original = initWorkspace(root).workspace.file;
    const p = workspacePaths(root);
    // Simulate a crash after state was created but before platform.workspace.json was written.
    rmSync(p.workspaceFile);
    writeFileSync(
      p.initMarker,
      JSON.stringify({
        workspaceId: original.workspaceId,
        environmentId: original.environmentId,
        createdAt: original.createdAt,
      }),
    );
    const result = initWorkspace(root);
    expect(result.recovered).toBe(true);
    expect(result.workspace.file).toMatchObject({
      workspaceId: original.workspaceId,
      environmentId: original.environmentId,
    });
    expect(existsSync(p.initMarker)).toBe(false);
  });

  it('finishes cleanup when the crash happened after the commit point', () => {
    const root = join(dir, 'acme');
    const original = initWorkspace(root).workspace.file;
    const p = workspacePaths(root);
    writeFileSync(
      p.initMarker,
      JSON.stringify({
        workspaceId: original.workspaceId,
        environmentId: original.environmentId,
        createdAt: original.createdAt,
      }),
    );
    expect(workspaceStatus(root).interruptedInit).toBe(true);
    const result = initWorkspace(root);
    expect(result.recovered).toBe(true);
    expect(existsSync(p.initMarker)).toBe(false);
  });

  it('refuses to adopt unknown existing platform state', () => {
    const root = join(dir, 'acme');
    const p = workspacePaths(root);
    mkdirSync(p.stateDir, { recursive: true });
    writeFileSync(p.controlDb, 'precious');
    expect(() => initWorkspace(root)).toThrowError(/refusing to adopt/);
    expect(readFileSync(p.controlDb, 'utf8')).toBe('precious');
  });

  it('refuses to continue with a control DB from a different workspace', () => {
    const root = join(dir, 'acme');
    const original = initWorkspace(root).workspace.file;
    const p = workspacePaths(root);
    rmSync(p.workspaceFile);
    writeFileSync(
      p.initMarker,
      JSON.stringify({
        workspaceId: 'ws_other',
        environmentId: original.environmentId,
        createdAt: original.createdAt,
      }),
    );
    expect(() => initWorkspace(root)).toThrowError(/different workspace/);
  });
});

describe('workspace discovery and validation', () => {
  it('discovers from nested directories, nearest workspace wins', () => {
    const outer = join(dir, 'outer');
    initWorkspace(outer);
    const inner = join(outer, 'apps', 'inner');
    initWorkspace(inner);
    const deep = join(inner, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    expect(discoverWorkspaceRoot(deep)).toBe(inner);
    expect(discoverWorkspaceRoot(join(outer, 'apps'))).toBe(outer);
    expect(discoverWorkspaceRoot(dir)).toBeUndefined();
  });

  it('uses an explicit workspace without walking up, and errors clearly otherwise', () => {
    const outer = join(dir, 'outer');
    initWorkspace(outer);
    const sub = join(outer, 'sub');
    mkdirSync(sub);
    expect(resolveWorkspaceRoot({ explicit: outer, cwd: '/' })).toBe(outer);
    expect(() => resolveWorkspaceRoot({ explicit: sub, cwd: '/' })).toThrowError(/No workspace at/);
    expect(() => resolveWorkspaceRoot({ cwd: dir })).toThrowError(/No workspace found/);
  });

  it('rejects corrupt, unknown-field and newer-format workspace files', () => {
    const root = join(dir, 'acme');
    const { workspace } = initWorkspace(root);
    const p = workspace.paths.workspaceFile;
    const good = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    writeFileSync(p, '{not json');
    expect(() => readWorkspace(root)).toThrowError(/not valid JSON/);
    writeFileSync(p, JSON.stringify({ ...good, extra: 1 }));
    expect(() => readWorkspace(root)).toThrowError(/invalid/);
    writeFileSync(p, JSON.stringify({ ...good, workspaceId: 'nope' }));
    expect(() => readWorkspace(root)).toThrowError(/invalid/);
    writeFileSync(p, JSON.stringify({ ...good, formatVersion: 99 }));
    expect(() => readWorkspace(root)).toThrowError(/newer than this runner/);
  });

  it('reports status read-only', () => {
    const root = join(dir, 'acme');
    initWorkspace(root, { name: 'Acme' });
    const s = workspaceStatus(root);
    expect(s).toMatchObject({ name: 'Acme', formatVersion: 1, interruptedInit: false });
    expect(s.control.pending).toEqual([]);
    expect(s.control.applied).toContain('0001_init');
  });
});

describe('runner lock', () => {
  const identity = (root: string) => ({
    workspaceId: readWorkspace(root).file.workspaceId,
    instanceId: 'instance-abcdef',
  });

  it('excludes a second acquirer in the same process, then allows it after release', () => {
    const root = join(dir, 'acme');
    initWorkspace(root);
    const p = workspacePaths(root);
    const lock = acquireRunnerLock(p, identity(root));
    expect(lock.info.epoch).toBe(1);
    expect(() => acquireRunnerLock(p, identity(root))).toThrowError(/Another runner already owns/);
    lock.release();
    const again = acquireRunnerLock(p, identity(root));
    expect(again.info.epoch).toBe(2);
    again.release();
  });

  it('excludes a runner in another process and recovers after it is SIGKILLed (no stale lock)', async () => {
    const root = join(dir, 'acme');
    initWorkspace(root);
    const p = workspacePaths(root);
    const script = fileURLToPath(new URL('./fixtures/hold-lock.mjs', import.meta.url));
    const child = spawn(process.execPath, [script, root], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const line = await new Promise<string>((resolve, reject) => {
      child.stdout?.on('data', (d: Buffer) => resolve(d.toString()));
      child.on('exit', (code) => reject(new Error(`child exited early: ${code}`)));
    });
    expect(line).toMatch(/LOCKED epoch=1/);

    let error: { code?: string; details?: Record<string, unknown> } | undefined;
    try {
      acquireRunnerLock(p, identity(root));
    } catch (e) {
      error = e as typeof error;
    }
    expect(error?.code).toBe('CONFLICT');
    expect(error?.details).toMatchObject({ reason: 'workspace-locked', holderPid: child.pid });
    expect(readRunnerInfo(p)).toMatchObject({ pid: child.pid, instanceId: 'child-instance-1' });

    await new Promise<void>((resolve) => {
      child.on('exit', () => resolve());
      child.kill('SIGKILL');
    });
    const recovered = acquireRunnerLock(p, identity(root));
    expect(recovered.info.epoch).toBe(2); // fencing epoch advanced past the dead runner
    recovered.release();
  });
});
