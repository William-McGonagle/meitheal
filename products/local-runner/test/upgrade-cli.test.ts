import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import {
  CONTROL_SCHEMA_VERSION,
  controlMigrations,
  diagnoseControlDb,
  migrate,
  openDatabase,
} from '@meitheal/adapter-sqlite';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'upg-cli-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args, '--workspace', root], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const json = (s: string) =>
  JSON.parse(s) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; details?: Record<string, unknown> };
  };

describe('platform upgrade CLI (17.08)', () => {
  it('diagnose reports current; upgrade is a no-op when already current', () => {
    const d = cli(['upgrade', 'diagnose', '--json']);
    expect(d.code, d.err + d.out).toBe(0);
    expect(json(d.out).data).toMatchObject({
      supportedVersion: CONTROL_SCHEMA_VERSION,
      diagnosis: { kind: 'current' },
    });
    const u = cli(['upgrade', '--json']);
    expect(u.code, u.err + u.out).toBe(0);
    expect(json(u.out).data).toMatchObject({ upgraded: false });
  });

  it('upgrades an older control schema and refuses newer-than-supported', () => {
    const paths = workspacePaths(root);
    // Rebuild control DB at an older prefix.
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${paths.controlDb}${suffix}`);
      } catch {
        /* absent */
      }
    }
    const older = controlMigrations.slice(0, 4);
    const db = openDatabase(paths.controlDb);
    migrate(db, older);
    db.close();
    expect(diagnoseControlDb(paths.controlDb).kind).toBe('needs-upgrade');

    const dry = cli(['upgrade', '--dry-run', '--json']);
    expect(dry.code, dry.err + dry.out).toBe(0);
    expect(json(dry.out).data?.diagnosis).toMatchObject({ kind: 'needs-upgrade' });

    const up = cli(['upgrade', '--json']);
    expect(up.code, up.err + up.out).toBe(0);
    const data = json(up.out).data as {
      upgraded: boolean;
      backedUp: boolean;
      backupPath: string;
    };
    expect(data.upgraded).toBe(true);
    expect(data.backedUp).toBe(true);
    expect(data.backupPath).toContain('control.sqlite');
    expect(diagnoseControlDb(paths.controlDb).kind).toBe('current');

    // Inject future migration id → refuse with structured error.
    const live = openDatabase(paths.controlDb);
    live
      .prepare(`INSERT INTO _migrations (id, checksum, applied_at) VALUES (?, ?, ?)`)
      .run('0099_future', 'sha256:abad', '2026-01-01T00:00:00.000Z');
    live.close();
    const bad = cli(['upgrade', '--json']);
    expect(bad.code).toBe(1);
    expect(json(bad.out).error).toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'newer-database' }),
    });
    const diag = cli(['upgrade', 'diagnose', '--json']);
    expect(diag.code).toBe(1);
    expect(json(diag.out).data?.diagnosis).toMatchObject({ kind: 'newer-than-supported' });
  }, 60_000);
});
