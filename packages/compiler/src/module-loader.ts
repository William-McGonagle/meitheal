/**
 * Shared helpers for loading authored modules (file routes, discovered definitions, API routes)
 * and walking source trees. Node-only; trusted-code execution (ADR-0010 / ADR-0013).
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { CompilerError, diagnostic } from './errors.js';
import type { ProjectLayout } from './project.js';

/**
 * Deterministic, symlink-safe file walk. Skips dot entries and `node_modules`.
 * `accept` receives the file base name and absolute path.
 */
export function walkFiles(root: string, accept: (name: string, abs: string) => boolean): string[] {
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = join(current, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (ent.isFile() && accept(ent.name, full)) out.push(full);
    }
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

async function writeReactStubs(dir: string): Promise<void> {
  await writeFile(
    join(dir, 'react-stub.mjs'),
    [
      `export const useState = (v) => [v, () => {}];`,
      `export const useEffect = () => {};`,
      `export const useMemo = (f) => f();`,
      `export const useCallback = (f) => f;`,
      `export const useRef = (v) => ({ current: v });`,
      `export const useContext = () => null;`,
      `export const createContext = () => ({ Provider: ({ children }) => children });`,
      `export const createElement = () => null;`,
      `export const Fragment = 'Fragment';`,
      `export default { useState, useEffect, useMemo, useCallback, useRef, useContext, createContext, createElement, Fragment };`,
      ``,
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    join(dir, 'jsx-stub.mjs'),
    `export const jsx = () => null; export const jsxs = () => null; export const Fragment = 'Fragment';\n`,
    'utf8',
  );
  await writeFile(
    join(dir, 'guest-stub.mjs'),
    [
      `export const createGuestApp = () => {};`,
      `export const useInvoke = () => async () => ({});`,
      `export const useNavigate = () => () => {};`,
      `export const useToast = () => () => {};`,
      `export const useGuestParams = () => ({});`,
      `export const useGuestReady = () => true;`,
      `export const useGuestContext = () => ({ params: {}, ready: true, contributions: {}, slotProps: {}, slotCallbackIds: [] });`,
      `export const useSlotProps = () => ({});`,
      `export const useSlotClaim = () => ({ claim: () => {}, release: () => {} });`,
      `export const Slot = () => null;`,
      `export const SlotOutlet = () => null;`,
      `export const GuestProvider = ({ children }) => children;`,
      ``,
    ].join('\n'),
    'utf8',
  );
}

/**
 * Bundle one authored module with esbuild (React / guest packages stubbed) and import its exports.
 * Trusted-code only: callers must have a valid trust approval (the module executes in-process).
 */
export async function loadModuleExports(
  project: ProjectLayout,
  absPath: string,
  label: string,
  diagnosticCode = 'FILE_ROUTE_BUNDLE',
): Promise<Record<string, unknown>> {
  const dir = await mkdtemp(join(tmpdir(), 'platform-module-'));
  const outfile = join(dir, 'mod.mjs');
  try {
    await writeReactStubs(dir);
    let result: esbuild.BuildResult;
    try {
      result = await esbuild.build({
        absWorkingDir: project.rootDir,
        entryPoints: [absPath],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
        outfile,
        write: true,
        logLevel: 'silent',
        legalComments: 'none',
        packages: 'bundle',
        jsx: 'automatic',
        alias: {
          react: join(dir, 'react-stub.mjs'),
          'react-dom': join(dir, 'react-stub.mjs'),
          'react/jsx-runtime': join(dir, 'jsx-stub.mjs'),
          'react/jsx-dev-runtime': join(dir, 'jsx-stub.mjs'),
          '@meitheal/guest/react': join(dir, 'guest-stub.mjs'),
          '@meitheal/guest': join(dir, 'guest-stub.mjs'),
        },
      });
    } catch (err) {
      // esbuild throws a BuildFailure (with `errors`) rather than returning them.
      const failures = (err as { errors?: esbuild.Message[] }).errors;
      if (!Array.isArray(failures)) throw err;
      throw new CompilerError('VALIDATION_FAILED', `failed to bundle ${label}`, {
        diagnostics: failures.map((e) =>
          diagnostic('error', diagnosticCode, e.text, {
            file: absPath,
            ...(e.location?.line !== undefined ? { line: e.location.line } : {}),
          }),
        ),
        cause: err,
      });
    }
    if (result.errors.length > 0) {
      throw new CompilerError('VALIDATION_FAILED', `failed to bundle ${label}`, {
        diagnostics: result.errors.map((e) =>
          diagnostic('error', diagnosticCode, e.text, { file: absPath }),
        ),
      });
    }
    return (await import(pathToFileURL(outfile).href)) as Record<string, unknown>;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
