#!/usr/bin/env node
// Spec 01.02: an SDK consumer must install WITHOUT SQLite/runner dependencies and bundle for a Worker target.
// Packs @meitheal/contracts and @meitheal/sdk, installs the tarballs into a throwaway project OUTSIDE the
// monorepo, then: (1) asserts the installed tree has no SQLite/runner/native packages, (2) strict-typechecks
// a consumer, (3) bundles it with esbuild for a Worker-like target (no Node built-ins), and (4) executes
// the bundle in a vm context exposing only Web-standard globals.
// This is a portability proxy, NOT a security boundary and NOT a substitute for real Worker/Miniflare testing.
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const work = mkdtempSync(join(tmpdir(), 'platform-sdk-consumer-'));
const keep = process.argv.includes('--keep');
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

try {
  const packs = join(work, 'packs');
  mkdirSync(packs);
  for (const pkg of ['contracts', 'sdk']) {
    run('pnpm', ['pack', '--pack-destination', packs], join(root, 'packages', pkg));
  }
  const tarballs = Object.fromEntries(
    readdirSync(packs).map((f) => [
      f.startsWith('meitheal-contracts') ? 'contracts' : 'sdk',
      join(packs, f),
    ]),
  );

  const app = join(work, 'consumer');
  mkdirSync(join(app, 'src'), { recursive: true });
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify(
      {
        name: 'sdk-consumer',
        private: true,
        type: 'module',
        dependencies: {
          '@meitheal/sdk': `file:${tarballs.sdk}`,
          '@meitheal/contracts': `file:${tarballs.contracts}`,
        },
        overrides: { '@meitheal/contracts': `file:${tarballs.contracts}` },
      },
      null,
      2,
    ),
  );
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error'], app);

  // (1) No SQLite / runner / native packages in the installed tree.
  const lock = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8'));
  const installed = Object.keys(lock.packages)
    .filter(Boolean)
    .map((p) => p.replace(/^node_modules\//, ''));
  const banned = installed.filter((p) =>
    /sqlite|better-sqlite3|libsql|drizzle|^@meitheal\/(core|local-runner|testkit|adapter)/.test(p),
  );
  if (banned.length)
    throw new Error(`consumer install pulled in forbidden packages: ${banned.join(', ')}`);
  const native = installed.filter((p) => existsSync(join(app, 'node_modules', p, 'binding.gyp')));
  if (native.length)
    throw new Error(`consumer install pulled in native packages: ${native.join(', ')}`);

  writeFileSync(
    join(app, 'src', 'main.ts'),
    `import { createClient, PlatformError, requireCapability, type Transport } from '@meitheal/sdk';

export async function main(transport: Transport): Promise<string> {
  const client = createClient({ transport });
  const session = await client.connect();
  const out = await client.invoke('fixture.echo', { hello: 'worker' });
  try {
    requireCapability(session.capabilities, 'email');
  } catch (e) {
    if (!(e instanceof PlatformError) || e.code !== 'CAPABILITY_UNAVAILABLE') throw e;
  }
  return JSON.stringify(out) + '|' + session.protocolVersion;
}
`,
  );
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          lib: ['ES2022', 'WebWorker'],
          types: [],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          verbatimModuleSyntax: true,
        },
        include: ['src'],
      },
      null,
      2,
    ),
  );

  // (2) Strict typecheck against the published-style declarations (skipLibCheck off).
  run(join(root, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], app);

  // (3) Worker-target bundle: neutral platform, worker conditions, no externals allowed.
  const out = join(app, 'dist', 'worker.js');
  const result = await build({
    entryPoints: [join(app, 'src', 'main.ts')],
    outfile: out,
    bundle: true,
    format: 'iife',
    globalName: 'consumer',
    platform: 'neutral',
    conditions: ['workerd', 'worker', 'browser', 'import'],
    mainFields: ['module', 'main'],
    target: 'es2022',
    metafile: true,
    logLevel: 'silent',
  });
  const nodeImports = Object.values(result.metafile.outputs)
    .flatMap((o) => o.imports)
    .filter((i) => i.external);
  if (nodeImports.length)
    throw new Error(`bundle has external imports: ${nodeImports.map((i) => i.path).join(', ')}`);
  const bundleText = readFileSync(out, 'utf8');
  if (
    /require\(["']node:|from ["']node:|process\.versions|require\(["'](fs|path|os|child_process)["']\)/.test(
      bundleText,
    )
  ) {
    throw new Error('bundle references Node built-ins');
  }

  // (4) Execute in a Web-only context: no process, require, Buffer, module or setImmediate.
  const sandbox = {
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    URL,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(bundleText, sandbox);
  const stubTransport = {
    handshake: async () => ({
      ok: true,
      value: {
        protocolVersion: '1.0.0',
        runtime: { kind: 'hosted', version: '1.0.0' },
        sdkRange: '*',
        capabilities: {
          capabilities: [{ id: 'storage', version: '1.0.0', status: 'available', modes: [] }],
        },
        correlationId: 'cor_stub',
      },
    }),
    capabilities: async () => ({ ok: true, value: { capabilities: [] } }),
    invoke: async (req) => ({
      ok: true,
      value: { correlationId: req.correlationId, output: req.input },
    }),
  };
  const result2 = await sandbox.consumer.main(stubTransport);
  if (result2 !== '{"hello":"worker"}|1.0.0')
    throw new Error(`unexpected consumer result: ${result2}`);

  const kb = Math.round(bundleText.length / 1024);
  console.log(
    `SDK consumer check passed: installed ${installed.length} packages (no SQLite/runner/native), strict typecheck ok, Worker bundle ${kb} KiB runs in a Web-only context.`,
  );
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
