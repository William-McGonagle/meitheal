import { realpathSync } from 'node:fs';
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { CompilerError, diagnostic } from './errors.js';

const WINDOWS_RESERVED = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/** Reject NUL bytes, backslashes in logical paths, and absolute/escape attempts. */
export function assertSafeRelativePath(pathInput: string, label: string): string {
  if (pathInput.length === 0) {
    throw new CompilerError('VALIDATION_FAILED', `${label} path is empty`, {
      diagnostics: [diagnostic('error', 'PATH_EMPTY', `${label} path is empty`)],
    });
  }
  if (pathInput.includes('\0')) {
    throw new CompilerError('VALIDATION_FAILED', `${label} path contains NUL`, {
      diagnostics: [diagnostic('error', 'PATH_NUL', `${label} path contains NUL byte`)],
    });
  }
  if (pathInput.includes('\\')) {
    throw new CompilerError('VALIDATION_FAILED', `${label} path contains backslash`, {
      diagnostics: [
        diagnostic('error', 'PATH_BACKSLASH', `${label} must use forward slashes only`),
      ],
    });
  }
  if (isAbsolute(pathInput) || pathInput.startsWith('/')) {
    throw new CompilerError('VALIDATION_FAILED', `${label} path must be relative`, {
      diagnostics: [diagnostic('error', 'PATH_ABSOLUTE', `${label} must not be absolute`)],
    });
  }
  const norm = normalize(pathInput);
  if (norm === '..' || norm.startsWith(`..${sep}`) || norm.split(sep).includes('..')) {
    throw new CompilerError('VALIDATION_FAILED', `${label} path escapes root`, {
      diagnostics: [diagnostic('error', 'PATH_ESCAPE', `${label} must not contain '..'`)],
    });
  }
  return norm.split(sep).join('/');
}

/**
 * Resolve `candidate` under `rootDir`, ensuring the result stays inside the root
 * (no `..`, absolute injection, or symlink escape when `checkSymlink` is true).
 */
export function resolveInsideRoot(
  rootDir: string,
  candidate: string,
  options: { readonly checkSymlink?: boolean; readonly label?: string } = {},
): string {
  const label = options.label ?? 'path';
  // Reject backslash tricks before any normalization that would rewrite them.
  const safeRel = assertSafeRelativePath(candidate, label);
  const rootResolved = resolve(rootDir);
  const full = resolve(rootResolved, safeRel);
  const rel = relative(rootResolved, full);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new CompilerError('VALIDATION_FAILED', `${label} resolves outside project root`, {
      diagnostics: [diagnostic('error', 'PATH_ESCAPE', `${label} escapes project root`)],
    });
  }
  if (options.checkSymlink === true) {
    try {
      const realRoot = realpathSync(rootResolved);
      const realFull = realpathSync(full);
      const realRel = relative(realRoot, realFull);
      if (realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new CompilerError('VALIDATION_FAILED', `${label} symlink escapes project root`, {
          diagnostics: [
            diagnostic('error', 'PATH_SYMLINK_ESCAPE', `${label} symlink escapes project root`),
          ],
        });
      }
    } catch (err) {
      if (err instanceof CompilerError) throw err;
      // File may not exist yet — only enforce when both sides resolve.
    }
  }
  return full;
}

export function isWindowsReservedName(pathSegment: string): boolean {
  const base = pathSegment.split('.')[0] ?? pathSegment;
  return WINDOWS_RESERVED.has(base.toUpperCase());
}

export function posixJoin(...parts: string[]): string {
  return parts
    .filter((p) => p.length > 0)
    .join('/')
    .replace(/\/+/g, '/');
}
