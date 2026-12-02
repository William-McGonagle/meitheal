import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  openSync,
  closeSync,
  readFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const SENSITIVE_KEY =
  /token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|csrf/i;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export type LogLevel = 'info' | 'warn' | 'error';
export interface Logger {
  log(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
}

/** Redact values under sensitive-looking keys, at any depth. Never log request bodies or credentials. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

/** JSON-lines logger with owner-only permissions and single-backup size rotation. */
export function createFileLogger(path: string, now: () => Date = () => new Date()): Logger {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
  return {
    log(level, event, fields = {}) {
      try {
        if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
      } catch {
        /* rotation is best effort */
      }
      const line = JSON.stringify({
        ts: now().toISOString(),
        level,
        event,
        ...(redact(fields) as object),
      });
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    },
  };
}

export function tailLines(file: string, n: number): string[] {
  const size = statSync(file).size;
  const max = 1024 * 1024;
  const text = readFileSync(file, 'utf8');
  const slice = size > max ? text.slice(-max) : text;
  return slice.split('\n').filter(Boolean).slice(-n);
}
