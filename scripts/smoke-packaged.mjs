#!/usr/bin/env node
// Phase 17.01 / 17.06 / 17.09: black-box smoke of a built `platform` CLI, driven only through its public
// surface (CLI + loopback HTTP). Works against the monorepo build or an unpacked runner bundle.
//
// Usage: node scripts/smoke-packaged.mjs [--bin <path/to/dist/bin.js>] [--require-shell] [--offline-guard]
//                                        [--json] [--out <report.json>]
//
// --offline-guard preloads (via NODE_OPTIONS) a best-effort guard into every `platform` process that records
// and rejects any non-loopback socket/DNS use. It is a regression tripwire for "works after install without a
// network", NOT network isolation: native code, other runtimes or a differently-spawned process can bypass it.
//
// Honesty: every check reports pass / fail / skipped. Nothing is inferred; on win32 the POSIX permission checks
// are skipped rather than passed. Exit code is 1 when any check fails.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const bin = resolve(opt('--bin') ?? join(root, 'products', 'local-runner', 'dist', 'bin.js'));
const requireShell = flag('--require-shell');
const offlineGuard = flag('--offline-guard');
const asJson = flag('--json');
const outFile = opt('--out');

const work = mkdtempSync(join(tmpdir(), 'platform-smoke-'));
const guardLog = join(work, 'offline-guard.log');
const guardFile = join(work, 'offline-guard.cjs');
const checks = [];
const record = (id, status, detail) => checks.push({ id, status, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const posix = process.platform !== 'win32';

if (offlineGuard) {
  writeFileSync(
    guardFile,
    `'use strict';
const net = require('node:net');
const dns = require('node:dns');
const fs = require('node:fs');
const log = process.env.PLATFORM_OFFLINE_GUARD_LOG;
const loopback = (h) => !h || h === 'localhost' || /^127\\./.test(h) || h === '::1' || h === '::ffff:127.0.0.1';
const violation = (kind, target) => {
  try { fs.appendFileSync(log, JSON.stringify({ kind, target, pid: process.pid }) + '\\n'); } catch {}
  return new Error('offline guard: blocked ' + kind + ' ' + target);
};
const connectOrig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  // net.connect() passes already-normalized args: [options, cb]; direct callers pass (options|port, host).
  const o = Array.isArray(a[0]) ? a[0][0] : a[0];
  const host = o && typeof o === 'object' ? (o.path ? undefined : o.host) : typeof o === 'number' || (typeof o === 'string' && /^\\d+$/.test(o)) ? (typeof a[1] === 'string' ? a[1] : undefined) : undefined;
  if (!loopback(host)) throw violation('connect', host);
  return connectOrig.apply(this, a);
};
const lookupOrig = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (!loopback(host)) throw violation('dns.lookup', host);
  return lookupOrig.call(this, host, ...rest);
};
`,
  );
}

const env = { ...process.env };
delete env.NODE_OPTIONS;
if (offlineGuard) {
  env.NODE_OPTIONS = `--require ${guardFile}`;
  env.PLATFORM_OFFLINE_GUARD_LOG = guardLog;
}

function cli(cliArgs, cwd) {
  const out = (() => {
    try {
      return execFileSync(process.execPath, [bin, ...cliArgs, '--json'], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      // Structured failures print JSON on stdout with a non-zero exit code.
      if (e.stdout) return e.stdout;
      throw e;
    }
  })();
  return JSON.parse(out);
}

function httpGet(url, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = request(url, { method: 'GET', headers, timeout: 10_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolveReq({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', rejectReq);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}

function tryConnect(host, port) {
  return new Promise((res) => {
    const s = connect({ host, port, timeout: 2000 });
    s.on('connect', () => (s.destroy(), res('connected')));
    s.on('timeout', () => (s.destroy(), res('timeout')));
    s.on('error', (e) => res(e.code ?? 'error'));
  });
}

let pid;
try {
  if (offlineGuard) {
    // Positive control: the guard must actually trip on a non-loopback target (TEST-NET-1, never routable),
    // otherwise a clean guard log would prove nothing. Violations from this probe are cleared afterwards.
    let tripped = false;
    try {
      execFileSync(
        process.execPath,
        [
          '-e',
          "const net=require('node:net');try{net.connect(80,'192.0.2.1')}catch(e){process.exit(/offline guard/.test(e.message)?42:1)};process.exit(1)",
        ],
        { env, stdio: 'ignore', timeout: 10_000 },
      );
    } catch (e) {
      tripped = e.status === 42;
    }
    record(
      'offline-guard-trips',
      tripped ? 'pass' : 'fail',
      tripped ? 'guard rejects a non-loopback connect (positive control)' : 'guard did not trip',
    );
    rmSync(guardLog, { force: true });
  }

  // 1. Environment (what the matrix row is about).
  const doctor = cli(['doctor'], work);
  const sqlite = doctor.data.checks.find((c) => c.id === 'sqlite');
  const nodeCheck = doctor.data.checks.find((c) => c.id === 'node-version');
  const sqliteVersion = /SQLite ([\d.]+)/.exec(sqlite?.message ?? '')?.[1];
  const environment = {
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    node: process.versions.node,
    sqliteVersion: sqliteVersion ?? null,
    bin,
  };
  record(
    'node-sqlite',
    sqlite?.status === 'ok' && nodeCheck?.status === 'ok' ? 'pass' : 'fail',
    `${nodeCheck?.message}; ${sqlite?.message}`,
  );

  // 2. Workspace init + private file permissions.
  const wsDir = join(work, 'ws');
  const init = cli(['init', wsDir, '--name', 'smoke'], work);
  record('init', init.ok ? 'pass' : 'fail', init.ok ? init.data.workspaceId : init.error?.message);
  if (posix && init.ok) {
    const state = join(wsDir, '.platform');
    const modes = {
      stateDir: statSync(state).mode & 0o777,
      controlDb: statSync(join(state, 'control.sqlite')).mode & 0o777,
    };
    record(
      'private-permissions',
      modes.stateDir === 0o700 && modes.controlDb === 0o600 ? 'pass' : 'fail',
      `.platform=${modes.stateDir.toString(8)} control.sqlite=${modes.controlDb.toString(8)} (expect 700/600)`,
    );
  } else {
    record('private-permissions', 'skipped', 'POSIX modes are not meaningful on win32');
  }

  // 3. Start (detached), health, loopback-only binding, Host validation.
  const started = cli(['start', '--background'], wsDir);
  if (!started.ok) {
    record('start', 'fail', started.error?.message ?? 'start failed');
  } else {
    pid = started.data.pid;
    const url = new URL(started.data.url);
    const port = Number(url.port);
    record('start', 'pass', `${started.data.url} pid ${pid} epoch ${started.data.epoch}`);

    const health = await httpGet(`${url.origin}/healthz`);
    record('healthz', health.status === 200 ? 'pass' : 'fail', `HTTP ${health.status}`);
    record(
      'loopback-url',
      url.hostname === '127.0.0.1' ? 'pass' : 'fail',
      `runner advertises ${url.hostname}`,
    );

    let externals = [];
    let ifaceError;
    try {
      externals = Object.values(networkInterfaces())
        .flat()
        .filter((i) => i && !i.internal && i.family === 'IPv4')
        .map((i) => i.address);
    } catch (e) {
      ifaceError = e.message; // e.g. restricted sandbox
    }
    if (externals.length === 0) {
      record(
        'not-listening-externally',
        'skipped',
        ifaceError
          ? `cannot enumerate network interfaces: ${ifaceError}`
          : 'no non-loopback IPv4 interface on this host',
      );
    } else {
      const results = await Promise.all(externals.map(async (a) => [a, await tryConnect(a, port)]));
      const leaked = results.filter(([, r]) => r === 'connected');
      record(
        'not-listening-externally',
        leaked.length === 0 ? 'pass' : 'fail',
        results.map(([a, r]) => `${a}:${port} -> ${r}`).join('; '),
      );
    }

    const foreign = await httpGet(`${url.origin}/healthz`, { host: 'evil.example' });
    record(
      'foreign-host-rejected',
      foreign.status === 421 ? 'pass' : 'fail',
      `Host: evil.example -> HTTP ${foreign.status} (expect 421)`,
    );

    // 4. Embedded shell assets (packaged bundles must carry them).
    const shell = await httpGet(`${url.origin}/`);
    const shellOk =
      shell.status === 200 &&
      /text\/html/.test(shell.headers['content-type'] ?? '') &&
      /script-src 'self'/.test(shell.headers['content-security-policy'] ?? '');
    record(
      'shell-assets',
      shellOk ? 'pass' : requireShell ? 'fail' : 'skipped',
      shellOk
        ? 'GET / -> 200 html with strict CSP'
        : `GET / -> HTTP ${shell.status}; shell build not found next to runner`,
    );

    // 5. A few real control-plane operations through the CLI.
    const db = cli(['database', 'create', 'smoke'], wsDir);
    record('database-create', db.ok ? 'pass' : 'fail', db.ok ? 'ok' : db.error?.message);
    const backup = cli(['database', 'backup'], wsDir);
    record(
      'workspace-backup',
      backup.ok ? 'pass' : 'fail',
      backup.ok ? 'ok' : backup.error?.message,
    );
    const open = cli(['open', '--no-open'], wsDir);
    record(
      'open-link',
      open.ok && /#exchange=/.test(open.data.url) ? 'pass' : 'fail',
      open.ok ? 'single-use link issued' : open.error?.message,
    );

    // 6. Graceful stop terminates the process and frees the port.
    const stopped = cli(['stop'], wsDir);
    const gone = await waitFor(() => !alive(pid));
    const refused = (await tryConnect('127.0.0.1', port)) !== 'connected';
    record(
      'stop-terminates',
      stopped.ok && gone && refused ? 'pass' : 'fail',
      `stop ok=${stopped.ok}, pid gone=${gone}, port closed=${refused}`,
    );
    pid = undefined;

    // 7. Crash recovery: SIGKILL, then a new runner takes over with a higher epoch.
    const second = cli(['start', '--background'], wsDir);
    if (!second.ok) {
      record('sigkill-recovery', 'fail', second.error?.message ?? 'restart failed');
    } else {
      pid = second.data.pid;
      const firstEpoch = second.data.epoch;
      if (posix) {
        process.kill(pid, 'SIGKILL');
        await waitFor(() => !alive(pid));
        const third = cli(['start', '--background'], wsDir);
        if (third.ok) pid = third.data.pid;
        record(
          'sigkill-recovery',
          third.ok && third.data.epoch > firstEpoch ? 'pass' : 'fail',
          third.ok
            ? `epoch ${firstEpoch} -> ${third.data.epoch} after SIGKILL`
            : (third.error?.message ?? 'restart failed'),
        );
      } else {
        record('sigkill-recovery', 'skipped', 'SIGKILL semantics differ on win32; not verified');
      }
      const final = cli(['stop'], wsDir);
      await waitFor(() => !alive(pid));
      record('final-stop', final.ok && !alive(pid) ? 'pass' : 'fail', `stop ok=${final.ok}`);
      pid = undefined;
    }
  }

  // 8. Offline guard result.
  if (offlineGuard) {
    const violations = existsSync(guardLog)
      ? readFileSync(guardLog, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    record(
      'offline-guard',
      violations.length === 0 ? 'pass' : 'fail',
      violations.length === 0
        ? 'no non-loopback connect/DNS attempted by any platform process (best-effort tripwire)'
        : violations.join(' | '),
    );
  } else {
    record('offline-guard', 'skipped', 'not requested (--offline-guard)');
  }

  const failed = checks.filter((c) => c.status === 'fail');
  const report = { environment, checks, ok: failed.length === 0 };
  if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(
      `platform smoke on ${environment.platform}-${environment.arch} (os ${environment.osRelease}), node ${environment.node}, SQLite ${environment.sqliteVersion}`,
    );
    for (const c of checks)
      console.log(`  ${c.status.toUpperCase().padEnd(7)} ${c.id}: ${c.detail}`);
    console.log(failed.length ? `FAILED: ${failed.length} check(s)` : 'smoke passed');
  }
  process.exitCode = failed.length ? 1 : 0;
} finally {
  // Never leave a runner behind, even on an unexpected error.
  if (pid && alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  rmSync(work, { recursive: true, force: true });
}
