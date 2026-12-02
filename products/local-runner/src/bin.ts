#!/usr/bin/env node
import { basename } from 'node:path';
import { commands } from './cli/commands.js';
import { runCli } from './cli/cli.js';

/** Prefer the invoked bin name (`meitheal` or legacy `platform`). */
const invoked = basename(process.argv[1] ?? 'meitheal').replace(/\.(js|mjs|cjs|ts)$/u, '');
const binName = invoked === 'platform' ? 'platform' : 'meitheal';

const code = await runCli(
  process.argv.slice(2),
  commands,
  {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    cwd: () => process.cwd(),
    env: process.env,
  },
  binName,
);
process.exitCode = code;
