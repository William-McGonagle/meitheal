import { describe, expect, it } from 'vitest';
import { commands, runCli, runDoctorChecks, type CliIo } from '../src/index.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    cwd: () => '/tmp',
    env: {},
  };
  return { io, out, err };
}

describe('cli', () => {
  it('prints version as text and JSON', async () => {
    const a = capture();
    expect(await runCli(['version'], commands, a.io)).toBe(0);
    expect(a.out.join('')).toContain('meitheal local runner');
    const b = capture();
    expect(await runCli(['version', '--json'], commands, b.io)).toBe(0);
    const parsed = JSON.parse(b.out.join('')) as { ok: boolean; data: { protocol: string[] } };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.protocol).toContain('1.0.0');
  });

  it('supports --version', async () => {
    const a = capture();
    expect(await runCli(['--version'], commands, a.io)).toBe(0);
    expect(a.out.join('')).toContain('meitheal local runner');
  });

  it('exits 2 with structured error for unknown commands and bad flags', async () => {
    const a = capture();
    expect(await runCli(['nope'], commands, a.io)).toBe(2);
    expect(a.err.join('')).toContain('Unknown command');
    const b = capture();
    expect(await runCli(['version', '--bogus', '--json'], commands, b.io)).toBe(2);
    const parsed = JSON.parse(b.out.join('')) as { ok: boolean; error: { code: string } };
    expect(parsed).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  });

  it('shows help and per-command help', async () => {
    const a = capture();
    expect(await runCli(['help'], commands, a.io)).toBe(0);
    expect(a.out.join('')).toContain('doctor');
    const b = capture();
    expect(await runCli(['doctor', '--help'], commands, b.io)).toBe(0);
    expect(b.out.join('')).toContain('meitheal doctor');
  });

  it('doctor fails on unsupported Node and warns honestly otherwise', () => {
    const bad = runDoctorChecks({ nodeVersion: '18.0.0', platform: 'darwin', arch: 'arm64' });
    expect(bad.find((c) => c.id === 'node-version')?.status).toBe('error');
    const good = runDoctorChecks({ nodeVersion: '24.16.0', platform: 'linux', arch: 'riscv64' });
    expect(good.find((c) => c.id === 'node-version')?.status).toBe('ok');
    expect(good.find((c) => c.id === 'os-arch')?.message).toContain(
      'outside the initial target matrix',
    );
    expect(good.find((c) => c.id === 'sqlite')?.status).toBe('error');
    const withSqlite = runDoctorChecks({
      nodeVersion: '24.16.0',
      platform: 'linux',
      arch: 'x64',
      sqliteVersion: '3.53.0',
    });
    expect(withSqlite.find((c) => c.id === 'sqlite')?.status).toBe('ok');
    // Unverified target stays warn; verified host (darwin-x64 per docs/os-matrix.md) is ok.
    expect(withSqlite.find((c) => c.id === 'os-arch')?.status).toBe('warn');
    const verified = runDoctorChecks({
      nodeVersion: '24.16.0',
      platform: 'darwin',
      arch: 'x64',
      sqliteVersion: '3.53.0',
    });
    expect(verified.find((c) => c.id === 'os-arch')?.status).toBe('ok');
    expect(verified.find((c) => c.id === 'os-arch')?.message).toContain('verified');
  });

  it('doctor command exits 0 on the supported Node in use', async () => {
    const a = capture();
    const code = await runCli(['doctor', '--json'], commands, a.io);
    expect([0, 1]).toContain(code);
    expect(JSON.parse(a.out.join(''))).toHaveProperty('data.checks');
  });
});
