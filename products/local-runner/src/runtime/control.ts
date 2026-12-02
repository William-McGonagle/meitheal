import { request } from 'node:http';
import { PlatformError } from '@meitheal/contracts';
import {
  probeRunnerLock,
  readRunnerInfo,
  type RunnerInfo,
  type WorkspacePaths,
} from '@meitheal/adapter-local';
import { LOOPBACK_HOST } from './runner.js';

export interface Health {
  ok: true;
  workspaceId: string;
  instanceId: string;
  epoch: number;
  version: string;
  uptimeMs: number;
}

/** GET /healthz on the loopback listener. Returns undefined on any failure (refused, timeout, bad body). */
export function fetchHealth(port: number, timeoutMs = 2000): Promise<Health | undefined> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: LOOPBACK_HOST,
        port,
        path: '/healthz',
        method: 'GET',
        headers: { host: `${LOOPBACK_HOST}:${port}` },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (body.length < 4096) body += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body) as Health;
            resolve(res.statusCode === 200 && parsed.ok === true ? parsed : undefined);
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(undefined));
    req.end();
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Wait until the advisory info shows a verified, healthy runner for this workspace. */
export async function waitForRunner(
  paths: WorkspacePaths,
  workspaceId: string,
  timeoutMs: number,
): Promise<{ info: RunnerInfo; health: Health } | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = readRunnerInfo(paths);
    if (info?.port !== undefined && info.workspaceId === workspaceId) {
      const health = await fetchHealth(info.port);
      if (health && health.instanceId === info.instanceId && health.workspaceId === workspaceId)
        return { info, health };
    }
    await sleep(100);
  }
  return undefined;
}

export interface StopResult {
  wasRunning: boolean;
  pid?: number;
}

/**
 * Stop the runner for a workspace. The target process is only signalled after its identity is verified
 * through the loopback health endpoint (workspace ID + instance ID match the advisory info), so a recycled
 * PID can never be killed. Success means the OS lock is free again.
 */
export async function stopRunner(
  paths: WorkspacePaths,
  workspaceId: string,
  timeoutMs = 10_000,
): Promise<StopResult> {
  if (!probeRunnerLock(paths).held) return { wasRunning: false };

  const verified = await waitForRunner(paths, workspaceId, 3000);
  if (!verified) {
    throw new PlatformError(
      'CONFLICT',
      'A runner holds the workspace lock but its identity could not be verified; not signalling any process',
      { details: { reason: 'unverified-runner' } },
    );
  }
  const { pid } = verified.info;
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    throw new PlatformError('INTERNAL', `Could not signal runner process ${pid}`, { cause: error });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!probeRunnerLock(paths).held) return { wasRunning: true, pid };
    await sleep(100);
  }
  throw new PlatformError(
    'DEADLINE_EXCEEDED',
    `Runner (pid ${pid}) did not stop within ${timeoutMs} ms`,
    {
      details: { pid },
    },
  );
}
