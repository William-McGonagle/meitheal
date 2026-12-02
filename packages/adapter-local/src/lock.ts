import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import { openDatabase } from '@meitheal/adapter-sqlite';
import { atomicWriteFile, ensurePrivateDir } from './fs-utils.js';
import type { WorkspacePaths } from './paths.js';

/**
 * One runner owns writes per workspace directory.
 *
 * The lock is an EXCLUSIVE SQLite transaction held for the life of the runner on `.platform/run/lock.sqlite`.
 * SQLite implements this with OS advisory file locks, which the OS releases when the process dies for any
 * reason (including SIGKILL), so a crashed runner never leaves a stale lock and a PID file is never trusted
 * for exclusion. `runner.json` is purely informational (who holds the lock, how to reach it).
 * Limitation: advisory locks are unreliable on network filesystems; workspaces must live on a local disk.
 */

export const runnerInfoSchema = z
  .object({
    pid: z.number().int().positive(),
    instanceId: z.string().min(8).max(64),
    startedAt: z.string(),
    workspaceId: z.string(),
    /** Present once the loopback listener is up. */
    port: z.number().int().min(1).max(65535).optional(),
    epoch: z.number().int().min(0),
  })
  .strict();
export type RunnerInfo = z.infer<typeof runnerInfoSchema>;

export interface RunnerLock {
  readonly info: RunnerInfo;
  /** Update the advisory info file (e.g. after the port is known). */
  updateInfo(patch: Partial<Pick<RunnerInfo, 'port'>>): void;
  release(): void;
}

function infoPath(paths: WorkspacePaths): string {
  return join(paths.runDir, 'runner.json');
}

export function readRunnerInfo(paths: WorkspacePaths): RunnerInfo | undefined {
  try {
    const parsed = runnerInfoSchema.safeParse(JSON.parse(readFileSync(infoPath(paths), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isBusy(error: unknown): boolean {
  const e = error as { errcode?: number; message?: string } | undefined;
  // SQLITE_BUSY = 5, SQLITE_LOCKED = 6
  return e?.errcode === 5 || e?.errcode === 6 || /database is locked|busy/i.test(e?.message ?? '');
}

/** Try to take the workspace lock without waiting. Throws CONFLICT if another runner holds it. */
export function acquireRunnerLock(
  paths: WorkspacePaths,
  identity: { workspaceId: string; instanceId: string; now?: () => Date },
): RunnerLock {
  ensurePrivateDir(paths.runDir);
  const lockDb: DatabaseSync = openDatabase(join(paths.runDir, 'lock.sqlite'), {
    wal: false,
    busyTimeoutMs: 0,
  });
  try {
    lockDb.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lockDb.close();
    if (isBusy(error)) {
      const holder = readRunnerInfo(paths);
      throw new PlatformError('CONFLICT', 'Another runner already owns this workspace', {
        details: {
          reason: 'workspace-locked',
          ...(holder ? { holderPid: holder.pid, holderPort: holder.port } : {}),
        },
      });
    }
    throw new PlatformError('INTERNAL', 'Could not acquire the workspace lock', { cause: error });
  }

  // Fencing epoch: strictly increases every time a runner takes ownership.
  let epoch: number;
  const control = openDatabase(paths.controlDb);
  try {
    control.exec('BEGIN IMMEDIATE');
    control
      .prepare('UPDATE workspace_metadata SET runner_epoch = runner_epoch + 1 WHERE singleton = 1')
      .run();
    const row = control
      .prepare('SELECT runner_epoch AS e FROM workspace_metadata WHERE singleton = 1')
      .get() as { e: number } | undefined;
    control.exec('COMMIT');
    epoch = row?.e ?? 0;
  } catch (error) {
    if (control.isTransaction) control.exec('ROLLBACK');
    lockDb.close();
    throw error;
  } finally {
    control.close();
  }

  let info: RunnerInfo = {
    pid: process.pid,
    instanceId: identity.instanceId,
    startedAt: (identity.now ?? (() => new Date()))().toISOString(),
    workspaceId: identity.workspaceId,
    epoch,
  };
  atomicWriteFile(infoPath(paths), `${JSON.stringify(info, null, 2)}\n`);
  let released = false;
  return {
    get info() {
      return info;
    },
    updateInfo(patch) {
      info = { ...info, ...patch };
      atomicWriteFile(infoPath(paths), `${JSON.stringify(info, null, 2)}\n`);
    },
    release() {
      if (released) return;
      released = true;
      try {
        // Drop the advisory info while we still hold the lock, so nobody reads a stale holder.
        rmSync(infoPath(paths), { force: true });
        lockDb.exec('ROLLBACK');
      } finally {
        lockDb.close();
      }
    },
  };
}

/**
 * Diagnostic probe: is the workspace lock currently held? Takes and immediately drops the lock when free,
 * without changing the fencing epoch or the info file. Inherently racy; never use it for exclusion.
 */
export function probeRunnerLock(paths: WorkspacePaths): { held: boolean; holder?: RunnerInfo } {
  ensurePrivateDir(paths.runDir);
  const db = openDatabase(join(paths.runDir, 'lock.sqlite'), { wal: false, busyTimeoutMs: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
    db.exec('ROLLBACK');
    return { held: false };
  } catch (error) {
    if (!isBusy(error)) throw error;
    const holder = readRunnerInfo(paths);
    return holder ? { held: true, holder } : { held: true };
  } finally {
    db.close();
  }
}
