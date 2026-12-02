#!/usr/bin/env node
// Phase 17.09: simple secret / credential pattern scan over tracked source.
// Heuristic only — not a substitute for a real secret-scanning service.
// Usage: node scripts/secret-scan.mjs [--json]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const asJson = process.argv.includes('--json');

const PATTERNS = [
  {
    id: 'aws-access-key',
    re: /AKIA[0-9A-Z]{16}/g,
  },
  {
    id: 'generic-api-key-assignment',
    re: /(?:api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*['"][A-Za-z0-9_-]{20,}['"]/gi,
  },
  {
    id: 'private-key-block',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  },
  {
    id: 'github-pat',
    re: /ghp_[A-Za-z0-9]{36}/g,
  },
  {
    id: 'slack-token',
    re: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  },
];

const IGNORE_PATH =
  /(^|\/)(node_modules|\.git|\.turbo|dist|\.platform-build|coverage|pnpm-lock\.yaml)(\/|$)/;
const ALLOWED_EXT = /\.(ts|tsx|js|mjs|cjs|json|yml|yaml|md|sh|env|toml)$/i;

function listFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split('\0').filter(Boolean);
  } catch {
    // No git index yet — fall back to a bounded find via git-less walk is awkward; use find.
    const out = execFileSync(
      'find',
      [
        '.',
        '-type',
        'f',
        '(',
        '-name',
        '*.ts',
        '-o',
        '-name',
        '*.tsx',
        '-o',
        '-name',
        '*.js',
        '-o',
        '-name',
        '*.mjs',
        '-o',
        '-name',
        '*.json',
        '-o',
        '-name',
        '*.yml',
        '-o',
        '-name',
        '*.yaml',
        '-o',
        '-name',
        '*.md',
        '-o',
        '-name',
        '*.env',
        ')',
      ],
      { cwd: root, encoding: 'utf8' },
    );
    return out
      .split('\n')
      .map((l) => l.replace(/^\.\//, ''))
      .filter(Boolean);
  }
}

const hits = [];
for (const rel of listFiles()) {
  if (IGNORE_PATH.test(rel)) continue;
  if (!ALLOWED_EXT.test(rel) && !/(^|\/)\.env/.test(rel)) continue;
  let text;
  try {
    text = readFileSync(join(root, rel), 'utf8');
  } catch {
    continue;
  }
  // Skip this scanner's own pattern source and fixture placeholders.
  if (rel === 'scripts/secret-scan.mjs') continue;
  for (const { id, re } of PATTERNS) {
    re.lastIndex = 0;
    const match = re.exec(text);
    if (match) {
      const line = text.slice(0, match.index).split('\n').length;
      hits.push({ id, file: rel, line, sample: match[0].slice(0, 24) + '…' });
    }
  }
}

if (asJson) {
  console.log(JSON.stringify({ ok: hits.length === 0, hits }, null, 2));
} else {
  if (hits.length === 0) console.log('Secret scan passed (no heuristic hits).');
  else {
    console.error(`Secret scan FAILED (${hits.length} hit(s)):`);
    for (const h of hits) console.error(`  - ${h.id} at ${h.file}:${h.line} (${h.sample})`);
  }
}
process.exit(hits.length === 0 ? 0 : 1);
