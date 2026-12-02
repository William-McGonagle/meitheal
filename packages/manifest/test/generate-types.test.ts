import type {
  CompilerHost,
  CompilerOptions,
  Diagnostic,
  ModuleResolutionCache,
  ResolvedModuleWithFailedLookupLocations,
  ResolvedProjectReference,
} from 'typescript';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildManifest,
  checkGenerated,
  generateTypes,
  ManifestAuthoringError,
  requireSafeIdent,
} from '../src/index.js';
import { sampleApp, sampleSchemaIR } from './helpers.js';

const SDK_SRC_INDEX = fileURLToPath(new URL('../../sdk/src/index.ts', import.meta.url));

/** Typecheck virtual files (rooted at `/`) with the TypeScript compiler API; returns messages. */
async function typecheckVirtual(
  files: readonly { readonly path: string; readonly content: string }[],
): Promise<string[]> {
  const ts = await import('typescript');
  const hostFiles = new Map<string, string>();
  for (const f of files) {
    hostFiles.set(`/${f.path}`, f.content);
  }

  const resolveVirtualPath = (fileName: string): string | undefined => {
    const normalized = fileName.replace(/\\/g, '/');
    if (hostFiles.has(normalized)) return normalized;
    if (normalized.endsWith('.js')) {
      const tsName = normalized.replace(/\.js$/, '.ts');
      if (hostFiles.has(tsName)) return tsName;
    }
    if (normalized.endsWith('.ts') && hostFiles.has(normalized)) return normalized;
    return undefined;
  };

  const compilerOptions: CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    noEmit: true,
  };

  const baseHost = ts.createCompilerHost(compilerOptions);
  const host: CompilerHost = {
    ...baseHost,
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      const resolved = resolveVirtualPath(fileName);
      if (resolved !== undefined) {
        return ts.createSourceFile(resolved, hostFiles.get(resolved)!, languageVersion, true);
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
    fileExists(fileName) {
      return resolveVirtualPath(fileName) !== undefined || baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      const resolved = resolveVirtualPath(fileName);
      if (resolved !== undefined) return hostFiles.get(resolved);
      return baseHost.readFile(fileName);
    },
    resolveModuleNameLiterals(
      moduleLiterals,
      containingFile,
      redirectedReference,
      options,
    ): readonly ResolvedModuleWithFailedLookupLocations[] {
      return moduleLiterals.map((literal) => {
        const spec = literal.text;
        if (spec === '@meitheal/sdk') {
          // Test-only: the manifest package must not depend on the SDK, but generated code does.
          return {
            resolvedModule: {
              resolvedFileName: SDK_SRC_INDEX,
              isExternalLibraryImport: false,
              extension: ts.Extension.Ts,
            },
          };
        }
        if (spec.startsWith('.')) {
          const containingDir = containingFile.replace(/\\/g, '/').replace(/\/[^/]+$/, '');
          const joined = `${containingDir}/${spec}`;
          const parts: string[] = [];
          for (const p of joined.split('/')) {
            if (p === '' || p === '.') continue;
            if (p === '..') parts.pop();
            else parts.push(p);
          }
          const abs = `/${parts.join('/')}`;
          const candidates = [
            abs,
            abs.endsWith('.js') ? abs.replace(/\.js$/, '.ts') : `${abs}.ts`,
            abs.endsWith('.js') ? abs : `${abs}.js`,
          ];
          for (const candidate of candidates) {
            const resolved = resolveVirtualPath(candidate);
            if (resolved) {
              return {
                resolvedModule: {
                  resolvedFileName: resolved,
                  isExternalLibraryImport: false,
                  extension: ts.Extension.Ts,
                },
              };
            }
          }
        }
        const fallback = ts.resolveModuleName(
          spec,
          containingFile,
          options,
          host,
          undefined as unknown as ModuleResolutionCache | undefined,
          redirectedReference as ResolvedProjectReference | undefined,
        );
        return { resolvedModule: fallback.resolvedModule };
      });
    },
    writeFile() {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (f: string) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };

  const rootNames = files.map((f) => `/${f.path}`);
  const program = ts.createProgram({ rootNames, options: compilerOptions, host });
  const diagnostics = ts.getPreEmitDiagnostics(program).filter((d: Diagnostic) => {
    const file = d.file?.fileName ?? '';
    return d.file === undefined || hostFiles.has(file);
  });
  const messages = diagnostics.map((d: Diagnostic) => {
    const line =
      d.file && d.start !== undefined
        ? `:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
        : '';
    const where = d.file ? `${d.file.fileName}${line}: ` : '';
    return where + ts.flattenDiagnosticMessageText(d.messageText, '\n');
  });
  return messages;
}

describe('generateTypes', () => {
  it('produces deterministic files with header digest', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const a = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: manifest.requires,
    });
    const b = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: manifest.requires,
    });
    expect(a.inputsDigest).toBe(b.inputsDigest);
    expect(a.digest).toBe(b.digest);
    expect(a.files.map((f) => f.path)).toEqual(b.files.map((f) => f.path));
    expect(a.files.every((f) => f.content.includes(a.inputsDigest))).toBe(true);
    expect(a.files.every((f) => f.content.endsWith('\n'))).toBe(true);
    expect(a.files.every((f) => !f.content.includes('\r'))).toBe(true);
  });

  it('emits schema record/create/patch/filter and field id map', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: ['db', 'auth'],
    });
    const schemaFile = result.files.find((f) => f.path === 'schemas/notes.schema.ts');
    expect(schemaFile).toBeDefined();
    expect(schemaFile!.content).toContain('export interface notesRecord');
    expect(schemaFile!.content).toContain('export interface notesCreate');
    expect(schemaFile!.content).toContain('export interface notesPatch');
    expect(schemaFile!.content).toContain('export interface notesFilter');
    expect(schemaFile!.content).toContain('notesFieldIds');
    expect(schemaFile!.content).toContain('ExactDecimal');
    expect(schemaFile!.content).toContain('WireBigInt');
  });

  it('emits function client signatures and capability union', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: manifest.requires,
    });
    const fnFile = result.files.find((f) => f.path === 'functions.ts');
    expect(fnFile!.content).toContain('notes_createInput');
    expect(fnFile!.content).toContain('notes_createClient');
    const capFile = result.files.find((f) => f.path === 'capabilities.ts');
    expect(capFile!.content).toContain('"db"');
    expect(capFile!.content).toContain('DeclaredCapability');
  });

  it('checkGenerated detects stale digest', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: manifest.requires,
    });
    expect(checkGenerated(result.files, result.inputsDigest).ok).toBe(true);
    expect(checkGenerated(result.files, result.inputsDigest).stale).toBe(false);
    const stale = checkGenerated(
      result.files,
      'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    );
    expect(stale.ok).toBe(false);
    expect(stale.stale).toBe(true);
  });

  it('checkGenerated fails on empty files', () => {
    const r = checkGenerated(
      [],
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
    expect(r.stale).toBe(true);
  });

  it('rejects identifier-unsafe names via requireSafeIdent', () => {
    expect(() => requireSafeIdent('foo`bar', 'x')).toThrow(ManifestAuthoringError);
    expect(() => requireSafeIdent('foo${x}', 'x')).toThrow(ManifestAuthoringError);
    expect(() => requireSafeIdent('a*/b', 'x')).toThrow(ManifestAuthoringError);
  });

  it('typechecks generated output with TypeScript compiler API', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: manifest.requires,
    });
    const messages = await typecheckVirtual(result.files);
    expect(messages, messages.join('\n\n')).toEqual([]);
  });

  it('emits tableId consts, typed table clients and a create{Schema}Db factory', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: ['db'],
    });
    const c = result.files.find((f) => f.path === 'schemas/notes.schema.ts')!.content;
    expect(c).toContain(
      `import { createDbClient, type DbTableClient, type DbTableMeta, type FunctionCtx } from '@meitheal/sdk';`,
    );
    expect(c).toContain('export const notesTableId = "tbl_note" as const;');
    expect(c).toContain(
      'export type notesTableClient = DbTableClient<notesRecord, notesCreate, notesPatch, notesFilter, string, keyof notesRecord & string>;',
    );
    expect(c).toContain('export const notes_schemaTables = {');
    expect(c).toContain('id: { id: "fld_id", kind: "uuid", nullable: false }');
    expect(c).toContain('big: { id: "fld_big", kind: "bigint", nullable: true }');
    expect(c).toContain('balance: { id: "fld_balance", kind: "decimal", nullable: false }');
    expect(c).toContain('primaryKey: ["id"]');
    expect(c).toContain('export interface NotesSchemaDb {');
    expect(c).toContain('readonly notes: notesTableClient;');
    expect(c).toContain(
      "export function createNotesSchemaDb(ctx: Pick<FunctionCtx, 'db'>, databaseAlias: string): NotesSchemaDb {",
    );
    expect(c).toContain('ctx.db(databaseAlias, `${schemaId}@${schemaVersion}`)');
    // The index re-exports the schema module, so the factory is reachable from the generated barrel.
    const index = result.files.find((f) => f.path === 'index.ts')!.content;
    expect(index).toContain(`export * from "./schemas/notes.schema.js";`);
  });

  it('a typed ctx.db consumer compiles and misuse is a type error', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = await generateTypes({
      manifest,
      schemas: [sampleSchemaIR()],
      capabilities: ['db'],
    });
    const good = `import type { FunctionCtx } from '@meitheal/sdk';
import { createNotesSchemaDb, notesFieldIds, type ExactDecimal } from './index.js';

export async function handler(ctx: FunctionCtx, id: string): Promise<string | null> {
  const db = createNotesSchemaDb(ctx, 'notes');
  const row = await db.notes.findById(id, { select: ['content'] });
  const page = await db.notes.findMany({
    where: { active: true, big: null },
    orderBy: [{ field: 'content', direction: 'asc' }],
    limit: 10,
  });
  await db.notes.create({ content: 'x', balance: '1.50' as ExactDecimal });
  const updated = await db.notes.update(id, { content: 'y' }, { expectedRevision: 1 });
  await db.notes.delete(id);
  const n: number = await db.notes.count({ where: { active: false } });
  void notesFieldIds.content;
  void page.rows[0]?.balance;
  void updated.revision;
  void n;
  return row ? row.content : null;
}
`;
    const ok = await typecheckVirtual([...result.files, { path: 'consumer.ts', content: good }]);
    expect(ok, ok.join('\n\n')).toEqual([]);

    const misuse: Array<[string, string]> = [
      ['unknown field on create', `await db.notes.create({ content: 'x', nope: 1 });`],
      ['wrong value type', `await db.notes.create({ content: 5 });`],
      ['missing required create field', `await db.notes.create({});`],
      ['unknown where field', `await db.notes.findMany({ where: { nope: 1 } });`],
      ['unknown table', `await db.customers.count();`],
      ['numeric id for a uuid pk', `await db.notes.findById(5);`],
      ['unknown orderBy field', `await db.notes.findMany({ orderBy: [{ field: 'nope' }] });`],
      ['reading an unselectable field', `const r = await db.notes.findById('x'); void r?.nope;`],
    ];
    // One program: each misuse sits alone on its own line; every such line must carry a diagnostic.
    const header = [
      `import type { FunctionCtx } from '@meitheal/sdk';`,
      `import { createNotesSchemaDb } from './index.js';`,
      `declare const ctx: FunctionCtx;`,
      `declare const db: ReturnType<typeof createNotesSchemaDb>;`,
      `void ctx;`,
    ];
    const lines = [...header, ...misuse.map(([, stmt]) => `async function _f() { ${stmt} }`)];
    const messages = await typecheckVirtual([
      ...result.files,
      { path: 'bad.ts', content: lines.join('\n') + '\n' },
    ]);
    misuse.forEach(([label], i) => {
      const lineNo = header.length + i + 1;
      expect(
        messages.some((m) => m.startsWith(`/bad.ts:${lineNo}:`)),
        `${label} should not typecheck`,
      ).toBe(true);
    });
    expect(messages.filter((m) => !m.startsWith('/bad.ts:'))).toEqual([]);
  }, 60_000);

  it('stable file ordering ignores schema insertion order', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const ir = sampleSchemaIR();
    const a = await generateTypes({
      manifest,
      schemas: [ir],
      capabilities: [{ id: 'auth' }, { id: 'db' }],
    });
    const b = await generateTypes({
      manifest,
      schemas: [ir],
      capabilities: [{ id: 'db' }, { id: 'auth' }],
    });
    expect(a.files.map((f) => f.path)).toEqual(b.files.map((f) => f.path));
    expect(a.digest).toBe(b.digest);
  });
});
