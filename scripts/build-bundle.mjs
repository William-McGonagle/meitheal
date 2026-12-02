#!/usr/bin/env node
// Phase 17.06: canonical entry for building the downloadable runner bundle.
// Implementation lives in package-runner.mjs (kept for existing CI/script callers).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync(
  process.execPath,
  [join(here, 'package-runner.mjs'), ...process.argv.slice(2)],
  {
    stdio: 'inherit',
  },
);
process.exit(result.status ?? 1);
