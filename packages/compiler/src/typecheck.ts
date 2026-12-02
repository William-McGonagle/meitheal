import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { diagnostic, type CompilerDiagnostic } from './errors.js';
import type { ProjectLayout } from './project.js';

function collectTsFiles(rootDir: string): string[] {
  const out: string[] = [];
  const skip = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.turbo',
    '.tmp',
    '.platform',
    'generated',
  ]);
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (skip.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && /\.tsx?$/.test(ent.name) && !ent.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  }
  out.sort();
  return out;
}

function tightenOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  return {
    ...options,
    noEmit: true,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noImplicitOverride: true,
    skipLibCheck: true,
    // Avoid chasing declaration maps into monorepo package sources (can loop via symlinks).
    declaration: false,
    declarationMap: false,
    composite: false,
    incremental: false,
    disableSourceOfProjectReferenceRedirect: true,
    types: [],
  };
}

function compilerOptionsForProject(project: ProjectLayout): ts.CompilerOptions {
  const configPath = join(project.rootDir, 'tsconfig.json');
  if (existsSync(configPath)) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, project.rootDir);
      return tightenOptions(parsed.options);
    }
  }
  return tightenOptions({
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts'],
    verbatimModuleSyntax: true,
    isolatedModules: true,
    rootDir: project.rootDir,
  });
}

/**
 * Strict typecheck via the TypeScript compiler API (`createProgram`, noEmit).
 */
export function typecheckProject(project: ProjectLayout): {
  readonly ok: boolean;
  readonly diagnostics: readonly CompilerDiagnostic[];
} {
  const configPath = join(project.rootDir, 'tsconfig.json');
  let rootNames: string[];
  let options: ts.CompilerOptions;

  if (existsSync(configPath)) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, project.rootDir);
      options = tightenOptions(parsed.options);
      rootNames = parsed.fileNames.filter(
        (f) =>
          !f.includes(`${join('node_modules')}`) &&
          !f.includes('node_modules/') &&
          !f.includes(`${join('.platform')}`) &&
          !f.includes('.platform/'),
      );
    } else {
      options = compilerOptionsForProject(project);
      rootNames = collectTsFiles(project.rootDir);
    }
  } else {
    options = compilerOptionsForProject(project);
    rootNames = collectTsFiles(project.rootDir);
  }

  // Ensure app entry is included
  if (!rootNames.includes(project.appEntry) && existsSync(project.appEntry)) {
    rootNames = [...rootNames, project.appEntry];
  }

  const program = ts.createProgram({
    rootNames,
    options,
  });
  const tsDiags = ts.getPreEmitDiagnostics(program);
  const diagnostics: CompilerDiagnostic[] = [];

  for (const d of tsDiags) {
    const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    let file: string | undefined;
    let line: number | undefined;
    let column: number | undefined;
    if (d.file && d.start !== undefined) {
      file = relative(project.rootDir, d.file.fileName);
      const pos = d.file.getLineAndCharacterOfPosition(d.start);
      line = pos.line + 1;
      column = pos.character + 1;
    }
    const severity =
      d.category === ts.DiagnosticCategory.Error
        ? 'error'
        : d.category === ts.DiagnosticCategory.Warning
          ? 'warning'
          : 'info';
    diagnostics.push(
      diagnostic(severity, `TS${d.code}`, message, {
        ...(file !== undefined ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(column !== undefined ? { column } : {}),
      }),
    );
  }

  const ok = !diagnostics.some((x) => x.severity === 'error');
  return { ok, diagnostics };
}

export function assertDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
