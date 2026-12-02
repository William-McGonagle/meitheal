import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initWorkspace, readRunnerInfo, workspacePaths } from '@meitheal/adapter-local';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'idc-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(() => {
  const info = readRunnerInfo(workspacePaths(root));
  if (info) {
    try {
      process.kill(info.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args, '--workspace', root], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const j = (s: string) => JSON.parse(s) as { ok: boolean; data?: Json; error?: { code: string } };

function post(port: number, path: string, body: unknown, origin: string) {
  return new Promise<{ status: number; body: Json }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          host: `127.0.0.1:${port}`,
          origin,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let t = '';
        res.on('data', (c: Buffer) => (t += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t) }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('identity CLI against a real runner process', () => {
  it('open → single-use link → browser exchange; personas via user add/list/disable', async () => {
    const noRunner = cli(['open', '--no-open', '--json']);
    expect(noRunner.code).toBe(1);
    expect(j(noRunner.out).error?.code).toBe('CONFLICT');

    const started = cli(['start', '--background', '--json']);
    expect(started.code, started.err + started.out).toBe(0);
    const port = Number(new URL(j(started.out).data.url).port);
    const origin = `http://127.0.0.1:${port}`;

    const opened = cli(['open', '--no-open', '--json']);
    expect(opened.code, opened.err + opened.out).toBe(0);
    const { url, code } = j(opened.out).data as { url: string; code: string };
    expect(new URL(url).hash).toBe(`#exchange=${code}`);
    expect(new URL(url).search).toBe(''); // never in the query string
    expect(cli(['open', '--no-open']).out).toContain('Single-use');

    const first = await post(port, '/auth/exchange', { code }, origin);
    expect(first.status).toBe(200);
    expect((await post(port, '/auth/exchange', { code }, origin)).status).toBe(401);

    expect(cli(['open', '--as', 'usr_x', '--no-open', '--json']).code).toBe(1); // test-only
    const added = cli(['user', 'add', 'Dee Dev', '--role', 'developer', '--json']);
    expect(added.code, added.err + added.out).toBe(0);
    const devId = j(added.out).data.user.id as string;
    expect(j(cli(['open', '--as', devId, '--no-open', '--json']).out).error?.code).toBe(
      'PERMISSION_DENIED',
    );
    expect(j(cli(['user', 'add', 'Boss', '--role', 'owner', '--json']).out).error?.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(cli(['user', 'add', 'NoRole']).code).toBe(2);

    const listed = cli(['user', 'list']);
    expect(listed.out).toContain('owner');
    expect(listed.out).toContain('Dee Dev');
    expect(cli(['user', 'disable', devId]).code).toBe(0);
    expect(cli(['user', 'list']).out).toContain('(disabled)');

    expect(cli(['stop']).code).toBe(0);
    expect(cli(['user', 'list', '--json']).code).toBe(1); // runner gone
  }, 90_000);
});
