#!/usr/bin/env node
/**
 * Reference-apps demo for Chrome (system browser) — ADR-0010 UI host + file routes.
 *
 * Prerequisites (from the monorepo root):
 *   pnpm --filter @meitheal/ui build
 *   pnpm --filter @meitheal/manifest build
 *   pnpm --filter @meitheal/compiler build
 *   pnpm --filter @meitheal/local-shell build
 *   pnpm --filter @meitheal/local-runner build
 *
 * Usage:
 *   node scripts/demo-reference-apps.mjs [workspace-dir]
 *   node scripts/demo-reference-apps.mjs --no-open   # print URLs only (do not launch Chrome)
 *
 * When workspace-dir is omitted, a temp directory is created under /tmp/fada-ref-apps-*.
 *
 * The script:
 *   1. initialises a fresh workspace
 *   2. builds examples/{crm,notes,invoicing,followup-workflow} with the real compiler
 *      (file routes under routes/ and slots/)
 *   3. starts the runner: public gateway + private control-plane (serves apps/local-shell/dist)
 *   4. creates databases crm + finance, installs apps with grant/schema approval
 *   5. creates member/viewer personas and seeds examples/seed data via functions
 *   6. opens Google Chrome with a single-use owner sign-in URL (unless --no-open)
 *
 * Two public browsers ports:
 *   apps UI     — CRM at `/`, plugins compose onto CRM pages
 *   control UI  — platform admin (databases, apps, interfaces, …)
 *
 * Stop with Ctrl+C. Does not run pnpm install or pnpm gate.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdtempSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MONOREPO = resolve(HERE, '..');
const RUNNER_DIST = join(MONOREPO, 'products', 'local-runner', 'dist');
const SHELL_DIST = join(MONOREPO, 'apps', 'local-shell', 'dist');
const COMPILER_DIST = join(MONOREPO, 'packages', 'compiler', 'dist', 'index.js');
const ADAPTER_LOCAL_DIST = join(MONOREPO, 'packages', 'adapter-local', 'dist', 'index.js');
const EXAMPLES = join(MONOREPO, 'examples');
const INSTALL_FLAGS = ['--approve-all-requested-grants', '--approve-all-proposed-schemas'];

/** Deterministic UUID seed ids (schema columns are uuid). */
const SEED_IDS = {
  acme: '00000000-0000-4000-8000-00000000a001',
  globex: '00000000-0000-4000-8000-00000000a002',
  denied: '00000000-0000-4000-8000-00000000a003',
  noteAcme: '00000000-0000-4000-8000-00000000b001',
  noteGlobex: '00000000-0000-4000-8000-00000000b002',
  invAcme: '00000000-0000-4000-8000-00000000c001',
  invGlobex: '00000000-0000-4000-8000-00000000c002',
};

const PLATFORM_PACKAGES = [
  'contracts',
  'sdk',
  'manifest',
  'schema',
  'policy',
  'workflows',
  'ui-protocol',
  'ui',
  'guest',
];

function die(msg, code = 1) {
  console.error(`demo-reference-apps: ${msg}`);
  process.exit(code);
}

/** Open URL in Google Chrome (system browser), not the Cursor embedded browser. */
function openInChrome(url) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', ['-a', 'Google Chrome', url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', 'chrome', url]]
        : ['google-chrome', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    // Fallback: macOS/Linux default browser.
    const [fbCmd, fbArgs] =
      process.platform === 'darwin'
        ? ['open', [url]]
        : process.platform === 'win32'
          ? ['cmd', ['/c', 'start', '""', url]]
          : ['xdg-open', [url]];
    const fb = spawn(fbCmd, fbArgs, { detached: true, stdio: 'ignore' });
    fb.on('error', () => undefined);
    fb.unref();
  });
  child.unref();
}

function parseArgs(argv) {
  const rest = argv.slice(2);
  let noOpen = false;
  const positional = [];
  for (const a of rest) {
    if (a === '--no-open') noOpen = true;
    else if (a.startsWith('-')) die(`unknown flag: ${a}`);
    else positional.push(a);
  }
  return { noOpen, workspaceArg: positional[0] };
}

function ensureBuilt() {
  if (!existsSync(join(RUNNER_DIST, 'index.js'))) {
    die(`missing ${RUNNER_DIST}/index.js — run: pnpm --filter @meitheal/local-runner build`);
  }
  if (!existsSync(join(SHELL_DIST, 'index.html'))) {
    die(`missing ${SHELL_DIST}/index.html — run: pnpm --filter @meitheal/local-shell build`);
  }
  if (!existsSync(COMPILER_DIST)) {
    die(`missing compiler dist — run: pnpm --filter @meitheal/compiler build`);
  }
  if (!existsSync(ADAPTER_LOCAL_DIST)) {
    die(`missing adapter-local dist — run: pnpm --filter @meitheal/adapter-local build`);
  }
  for (const name of ['crm', 'notes', 'invoicing', 'followup-workflow']) {
    if (!existsSync(join(EXAMPLES, name, 'app.ts'))) {
      die(`missing examples/${name}/app.ts`);
    }
  }
}

function linkWorkspacePackages(projectDir) {
  const nm = join(projectDir, 'node_modules', '@meitheal');
  mkdirSync(nm, { recursive: true });
  for (const pkg of PLATFORM_PACKAGES) {
    const target = join(MONOREPO, 'packages', pkg);
    const link = join(nm, pkg);
    if (!existsSync(target) || existsSync(link)) continue;
    try {
      symlinkSync(target, link, 'dir');
    } catch {
      /* ignore */
    }
  }
  const linkThirdParty = (name, candidates) => {
    const link = join(projectDir, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    if (existsSync(link)) return;
    for (const target of candidates) {
      if (!existsSync(target)) continue;
      try {
        symlinkSync(target, link, 'dir');
      } catch {
        /* ignore */
      }
      break;
    }
  };
  linkThirdParty('zod', [
    join(MONOREPO, 'node_modules', 'zod'),
    join(MONOREPO, 'packages', 'manifest', 'node_modules', 'zod'),
    join(MONOREPO, 'packages', 'sdk', 'node_modules', 'zod'),
  ]);
  linkThirdParty('react', [
    join(MONOREPO, 'node_modules', 'react'),
    join(MONOREPO, 'apps', 'local-shell', 'node_modules', 'react'),
    join(MONOREPO, 'packages', 'guest', 'node_modules', 'react'),
  ]);
  linkThirdParty('react-dom', [
    join(MONOREPO, 'node_modules', 'react-dom'),
    join(MONOREPO, 'apps', 'local-shell', 'node_modules', 'react-dom'),
    join(MONOREPO, 'packages', 'guest', 'node_modules', 'react-dom'),
  ]);
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    s.on('error', reject);
  });
}

async function buildExample(name, buildRoot) {
  const src = join(EXAMPLES, name);
  const projectDir = join(buildRoot, name);
  cpSync(src, projectDir, {
    recursive: true,
    filter: (p) => !p.includes(`${name}/node_modules`) && !p.includes(`${name}/.platform`),
  });
  writeFileSync(join(projectDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  linkWorkspacePackages(projectDir);

  const compiler = await import(pathToFileURL(COMPILER_DIST).href);
  const project = compiler.resolveProject(projectDir);
  const trust = await compiler.approveTrust({
    projectDir: project.rootDir,
    reason: 'demo-reference-apps',
  });
  const extracted = await compiler.extractManifest(project, { trusted: trust });
  const compile = await compiler.compileApp(project, {
    manifest: extracted.manifest,
    schemas: extracted.schemas,
    skipTypecheck: true,
    skipGeneratedCheck: true,
  });
  const outDir = join(projectDir, '.platform', 'artifact');
  rmSync(outDir, { recursive: true, force: true });
  const artifact = await compiler.buildArtifact({
    project,
    manifest: extracted.manifest,
    compile,
    outDir,
    schemas: extracted.schemas,
    workflows: extracted.workflows,
  });
  return { dir: artifact.dir, digest: artifact.digest, name };
}

async function adminJson(port, key, method, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

async function main() {
  ensureBuilt();

  const { noOpen, workspaceArg } = parseArgs(process.argv);
  // Prefer /tmp/fada-* so crash cleanup (`rm -rf /tmp/fada-*`) matches the harness.
  const workspace = workspaceArg
    ? resolve(process.cwd(), workspaceArg)
    : mkdtempSync(join('/tmp', 'fada-ref-apps-'));
  mkdirSync(workspace, { recursive: true });
  const buildRoot = join(workspace, '_build');
  mkdirSync(buildRoot, { recursive: true });

  const { initWorkspace, workspacePaths, adminKeyPath } = await import(
    pathToFileURL(ADAPTER_LOCAL_DIST).href
  );
  const { startRunner, runCli, commands } = await import(
    pathToFileURL(join(RUNNER_DIST, 'index.js')).href
  );

  console.error('demo-reference-apps: initialising workspace…');
  initWorkspace(workspace, { name: 'reference-apps-demo' });

  console.error('demo-reference-apps: compiling example apps…');
  const artifacts = {
    crm: await buildExample('crm', buildRoot),
    notes: await buildExample('notes', buildRoot),
    invoicing: await buildExample('invoicing', buildRoot),
    followup: await buildExample('followup-workflow', buildRoot),
  };
  for (const a of Object.values(artifacts)) {
    console.error(`  ${a.name}: ${a.digest}`);
  }

  const port = await freePort();
  console.error(`demo-reference-apps: starting runner on port ${port}…`);
  // testMode enables `--as` / viewer exchange for denial checks in the browser.
  const runner = await startRunner({
    root: workspace,
    port,
    handleSignals: true,
    shellDir: SHELL_DIST,
    testMode: true,
  });

  const key = readFileSync(adminKeyPath(workspacePaths(workspace)), 'utf8').trim();

  const out = [];
  const err = [];
  const io = {
    stdout: (t) => {
      out.push(t);
    },
    stderr: (t) => {
      err.push(t);
      process.stderr.write(t);
    },
    cwd: () => workspace,
    env: process.env,
  };

  async function cli(args) {
    out.length = 0;
    err.length = 0;
    const code = await runCli([...args, '--workspace', workspace, '--json'], commands, io);
    const joined = out.join('');
    let body;
    try {
      body = JSON.parse(joined);
    } catch {
      body = { ok: false, raw: joined };
    }
    return { code, body, text: joined, err: err.join('') };
  }

  console.error('demo-reference-apps: creating databases…');
  for (const alias of ['crm', 'finance']) {
    const r = await cli(['database', 'create', alias]);
    if (r.code !== 0) die(`database create ${alias} failed: ${r.err || r.text}`);
  }

  console.error('demo-reference-apps: installing apps…');
  for (const a of [artifacts.crm, artifacts.notes, artifacts.invoicing, artifacts.followup]) {
    const r = await cli(['app', 'install', a.dir, ...INSTALL_FLAGS]);
    if (r.code !== 0) die(`app install ${a.name} failed (${r.code}): ${r.err || r.text}`);
    console.error(`  installed ${a.name}`);
  }

  console.error('demo-reference-apps: creating personas…');
  const ops = await adminJson(port, key, 'POST', '/_admin/users', {
    displayName: 'Blake Ops',
    role: 'member',
  });
  if (ops.status !== 201) die(`create ops user failed: ${JSON.stringify(ops.body)}`);
  const viewer = await adminJson(port, key, 'POST', '/_admin/users', {
    displayName: 'Casey Viewer',
    role: 'viewer',
  });
  if (viewer.status !== 201) die(`create viewer user failed: ${JSON.stringify(viewer.body)}`);
  const opsId = ops.body?.data?.user?.id;
  const viewerId = viewer.body?.data?.user?.id;

  const ownerList = await adminJson(port, key, 'GET', '/_admin/users');
  const owner =
    (ownerList.body?.data?.users ?? ownerList.body?.data ?? []).find?.((u) =>
      (u.roles ?? []).includes('owner'),
    ) ?? null;
  // Fallback: list via CLI.
  let ownerId = owner?.id;
  if (!ownerId) {
    const listed = await cli(['user', 'list']);
    const users = listed.body?.data?.users ?? listed.body?.users ?? [];
    ownerId = users.find((u) => (u.roles ?? []).includes('owner'))?.id;
  }
  if (!ownerId) die('could not resolve owner user id');

  console.error('demo-reference-apps: seeding reference data via functions…');
  // Prefer admin function invoke so we do not depend on physical table names in fixtures.
  async function invoke(contractId, input) {
    const res = await adminJson(port, key, 'POST', '/_admin/functions/invoke', {
      contractId,
      input,
      as: ownerId,
    });
    if (res.status >= 400) {
      // Some builds use /_admin/invoke — try CLI fallback.
      const r = await cli([
        'function',
        'call',
        contractId,
        '--input',
        JSON.stringify(input),
        '--as',
        ownerId,
      ]);
      if (r.code !== 0) {
        die(`invoke ${contractId} failed: ${JSON.stringify(res.body)} / ${r.err || r.text}`);
      }
      return r.body?.data ?? r.body;
    }
    return res.body?.data ?? res.body;
  }

  await invoke('crm.customers.create', {
    id: SEED_IDS.acme,
    name: 'Acme Robotics',
    active: true,
    ownerId: opsId,
    email: 'billing@acme.example',
  });
  await invoke('crm.customers.create', {
    id: SEED_IDS.globex,
    name: 'Globex Supplies',
    active: true,
    ownerId: opsId,
    email: 'ap@globex.example',
  });
  await invoke('crm.customers.create', {
    id: SEED_IDS.denied,
    name: 'Restricted Holdings',
    active: false,
    ownerId,
    email: null,
  });
  await invoke('crm.notes.create', {
    id: SEED_IDS.noteAcme,
    customerId: SEED_IDS.acme,
    body: 'Kickoff call completed — interested in annual plan.',
    authorId: opsId,
  });
  await invoke('crm.notes.create', {
    id: SEED_IDS.noteGlobex,
    customerId: SEED_IDS.globex,
    body: 'Requested net-30 terms.',
    authorId: opsId,
  });
  await invoke('finance.invoices.create', {
    id: SEED_IDS.invAcme,
    customerId: SEED_IDS.acme,
    amountCents: 125000,
  });
  await invoke('finance.invoices.create', {
    id: SEED_IDS.invGlobex,
    customerId: SEED_IDS.globex,
    amountCents: 48000,
  });
  await invoke('finance.invoices.mark-paid', { invoiceId: SEED_IDS.invGlobex });

  // Also write UUID-corrected fixture copies into the workspace for operators.
  const seedOut = join(workspace, 'seed');
  mkdirSync(seedOut, { recursive: true });
  writeFileSync(
    join(seedOut, 'ids.json'),
    JSON.stringify({ ...SEED_IDS, ownerId, opsId, viewerId }, null, 2),
  );

  const appsExchange = await adminJson(port, key, 'POST', '/_admin/exchange', { ui: 'apps' });
  if (appsExchange.status !== 200) {
    die(`failed to issue apps sign-in code: ${JSON.stringify(appsExchange.body)}`);
  }
  const appsSignInUrl =
    appsExchange.body?.data?.url ??
    `http://127.0.0.1:${port}/#exchange=${appsExchange.body?.data?.code}`;

  const controlExchange = await adminJson(port, key, 'POST', '/_admin/exchange', {
    ui: 'control',
  });
  const controlSignInUrl =
    controlExchange.status === 200
      ? (controlExchange.body?.data?.url ??
        `${runner.controlUiUrl}/#exchange=${controlExchange.body?.data?.code}`)
      : '';

  const viewerExchange = await adminJson(port, key, 'POST', '/_admin/exchange', {
    as: viewerId,
    ui: 'apps',
  });
  const viewerUrl =
    viewerExchange.status === 200
      ? (viewerExchange.body?.data?.url ??
        `http://127.0.0.1:${port}/#exchange=${viewerExchange.body?.data?.code}`)
      : '';

  // Apps UI remaps catalog /customers → `/` and /customers/:id → /:id
  const appsHomeUrl = `${runner.url}/`;
  const acmeProfileUrl = `${runner.url}/${SEED_IDS.acme}`;

  console.log(`APPS_SIGN_IN_URL=${appsSignInUrl}`);
  console.log(`CONTROL_SIGN_IN_URL=${controlSignInUrl}`);
  console.log(`APPS_URL=${runner.url}`);
  console.log(`CONTROL_UI_URL=${runner.controlUiUrl ?? ''}`);
  console.log(`CONTROL_API_URL=${runner.controlUrl ?? ''}`);
  console.log(`APPS_HOME_URL=${appsHomeUrl}`);
  console.log(`ACME_PROFILE_URL=${acmeProfileUrl}`);
  console.log(`WORKSPACE=${workspace}`);
  console.log(`PID=${process.pid}`);
  console.log(`OWNER_ID=${ownerId}`);
  console.log(`VIEWER_ID=${viewerId}`);
  console.log(`OPS_ID=${opsId}`);
  console.log(`SEED_ACME=${SEED_IDS.acme}`);
  console.log(`SEED_GLOBEX=${SEED_IDS.globex}`);
  if (viewerUrl) console.log(`VIEWER_SIGN_IN_URL=${viewerUrl}`);
  console.error('');
  console.error('────────────────────────────────────────────────────────────');
  console.error('Demo ready — two browsers ports (apps UI ≠ control UI).');
  console.error('────────────────────────────────────────────────────────────');
  console.error('Apps UI (CRM at /, Notes/Invoices plug in) — sign in first:');
  console.error(`  ${appsSignInUrl}`);
  console.error(`  Home:     ${appsHomeUrl}`);
  console.error(`  Acme:     ${acmeProfileUrl}`);
  console.error('');
  console.error('Control-plane UI (platform admin) — separate port/session:');
  console.error(`  ${controlSignInUrl || runner.controlUiUrl}`);
  console.error('');
  console.error('Walkthrough: apps sign-in → / (customers) → open Acme → Notes + Invoices.');
  console.error('Optional: control sign-in → Interfaces → toggle Notes → refresh Acme tab.');
  console.error('Runner is in the foreground. Press Ctrl+C to stop.');
  console.error('────────────────────────────────────────────────────────────');

  if (!noOpen) {
    console.error('Opening Google Chrome (apps UI sign-in)…');
    openInChrome(appsSignInUrl);
    if (controlSignInUrl) {
      console.error('Opening Google Chrome (control UI sign-in)…');
      openInChrome(controlSignInUrl);
    }
  } else {
    console.error('--no-open: not launching a browser.');
  }

  await runner.stopped;
  console.error('demo-reference-apps: runner stopped.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
