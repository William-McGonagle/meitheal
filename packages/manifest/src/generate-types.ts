import { digestJson, type Digest } from '@meitheal/contracts';
import type { FieldIR, SchemaIR, TableIR } from '@meitheal/schema';
import type { CapabilityRequirement, KnownCapabilityId } from './capabilities.js';
import { freezeDeep } from './freeze.js';
import type { AppManifest } from './manifest-types.js';
import { requireSafeIdent, sanitizeIdentifier, tsStringLiteral } from './sanitize.js';

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

export interface DependencyContractInput {
  readonly kind: 'function' | 'event' | 'interface' | 'schema';
  readonly id: string;
  readonly version: string;
  readonly inputSchema?: { readonly [key: string]: unknown };
  readonly outputSchema?: { readonly [key: string]: unknown };
  readonly payloadSchema?: { readonly [key: string]: unknown };
}

export interface GenerateTypesInput {
  readonly manifest: AppManifest;
  readonly schemas: readonly SchemaIR[];
  readonly dependencyContracts?: readonly DependencyContractInput[];
  readonly capabilities: readonly CapabilityRequirement[] | readonly KnownCapabilityId[];
}

export interface GenerateTypesResult {
  readonly files: readonly GeneratedFile[];
  readonly digest: Digest;
  readonly inputsDigest: Digest;
}

function fieldTsType(field: FieldIR): string {
  switch (field.type.kind) {
    case 'uuid':
    case 'text':
    case 'timestamp':
    case 'date':
      return 'string';
    case 'integer':
      return 'number';
    case 'bigint':
      return 'WireBigInt';
    case 'decimal':
      return 'ExactDecimal';
    case 'boolean':
      return 'boolean';
    case 'enum':
      return field.type.values.map((v) => tsStringLiteral(v)).join(' | ');
    case 'json':
      return 'JsonValue';
  }
}

/** `notes_schema` → `NotesSchema` (used for exported factory/interface names). */
function pascalIdent(ident: string): string {
  const out = ident
    .split('_')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return out.length > 0 ? out : 'Schema';
}

/** Wire kind carried by generated table metadata (enum/date stay distinct for local validation). */
function fieldMetaKind(field: FieldIR): string {
  return field.type.kind;
}

function optionalOnCreate(field: FieldIR): boolean {
  return field.nullable || field.default !== undefined;
}

function generateSchemaFile(ir: SchemaIR, header: string): GeneratedFile {
  const schemaIdent = requireSafeIdent(ir.id.replace(/\./g, '_'), `schemas.${ir.id}`);
  const lines: string[] = [header, ''];
  lines.push(`import type { ExactDecimal, WireBigInt, JsonValue } from '../_shared.js';`);
  lines.push(
    `import { createDbClient, type DbTableClient, type DbTableMeta, type FunctionCtx } from '@meitheal/sdk';`,
  );
  lines.push('');
  lines.push(`export const schemaId = ${tsStringLiteral(ir.id)} as const;`);
  lines.push(`export const schemaVersion = ${tsStringLiteral(ir.version)} as const;`);
  lines.push('');

  for (const table of ir.tables) {
    emitTable(lines, table, schemaIdent);
  }

  lines.push(`export interface ${schemaIdent}Schema {`);
  for (const table of ir.tables) {
    const tName = requireSafeIdent(table.name, `schemas.${ir.id}.${table.name}`);
    lines.push(`  ${tName}: {`);
    lines.push(`    record: ${tName}Record;`);
    lines.push(`    create: ${tName}Create;`);
    lines.push(`    patch: ${tName}Patch;`);
    lines.push(`    filter: ${tName}Filter;`);
    lines.push(`    fieldIds: typeof ${tName}FieldIds;`);
    lines.push(`  };`);
  }
  lines.push(`}`);
  lines.push('');

  emitDbClient(lines, ir, schemaIdent);

  return {
    path: `schemas/${ir.id}.ts`,
    content: lines.join('\n'),
  };
}

/**
 * Typed `ctx.db` client (06.01): table id consts, per-table typed clients built from
 * Record/Create/Patch/Filter, immutable table metadata and a `create{Schema}Db(ctx, alias)` factory.
 * The factory wraps `ctx.db(alias, "<schemaId>@<schemaVersion>")` — all calls still go through the
 * trusted gateway; the exact schema version and physical mapping are resolved on the server.
 */
function emitDbClient(lines: string[], ir: SchemaIR, schemaIdent: string): void {
  const pascal = requireSafeIdent(pascalIdent(schemaIdent), `schemas.${ir.id}.db`);

  for (const table of ir.tables) {
    const tName = requireSafeIdent(table.name, `table.${table.name}`);
    const pkFields = table.primaryKey.map((id) => table.fields.find((f) => f.id === id));
    const single = pkFields.length === 1 ? pkFields[0] : undefined;
    const idType = single ? fieldTsType(single) : 'never';
    lines.push(`export const ${tName}TableId = ${tsStringLiteral(table.id)} as const;`);
    lines.push(
      `export type ${tName}TableClient = DbTableClient<${tName}Record, ${tName}Create, ${tName}Patch, ${tName}Filter, ${idType}, keyof ${tName}Record & string>;`,
    );
    lines.push('');
  }

  lines.push(`export const ${schemaIdent}Tables = {`);
  for (const table of ir.tables) {
    const tName = requireSafeIdent(table.name, `table.${table.name}`);
    const pk = table.primaryKey.map((id) => {
      const f = table.fields.find((x) => x.id === id);
      return tsStringLiteral(requireSafeIdent(f ? f.name : id, `table.${table.name}.primaryKey`));
    });
    lines.push(`  ${tName}: {`);
    lines.push(`    tableId: ${tsStringLiteral(table.id)},`);
    lines.push(`    primaryKey: [${pk.join(', ')}],`);
    lines.push(`    fields: {`);
    for (const f of table.fields) {
      const fname = requireSafeIdent(f.name, `field.${f.name}`);
      lines.push(
        `      ${fname}: { id: ${tsStringLiteral(f.id)}, kind: ${tsStringLiteral(fieldMetaKind(f))}, nullable: ${f.nullable ? 'true' : 'false'} },`,
      );
    }
    lines.push(`    },`);
    lines.push(`  },`);
  }
  lines.push(`} as const satisfies Readonly<Record<string, DbTableMeta>>;`);
  lines.push('');

  lines.push(`export interface ${pascal}Db {`);
  for (const table of ir.tables) {
    const tName = requireSafeIdent(table.name, `table.${table.name}`);
    lines.push(`  readonly ${tName}: ${tName}TableClient;`);
  }
  lines.push(`}`);
  lines.push('');
  lines.push(
    `export function create${pascal}Db(ctx: Pick<FunctionCtx, 'db'>, databaseAlias: string): ${pascal}Db {`,
  );
  lines.push(
    `  return createDbClient<${pascal}Db>(ctx.db(databaseAlias, \`\${schemaId}@\${schemaVersion}\`), ${schemaIdent}Tables);`,
  );
  lines.push(`}`);
  lines.push('');
}

function emitTable(lines: string[], table: TableIR, _schemaIdent: string): void {
  const tName = requireSafeIdent(table.name, `table.${table.name}`);
  const pkSet = new Set(table.primaryKey);

  // Stable field ID const map
  lines.push(`export const ${tName}FieldIds = {`);
  const sortedFields = [...table.fields].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const f of sortedFields) {
    const fname = requireSafeIdent(f.name, `field.${f.name}`);
    lines.push(`  ${fname}: ${tsStringLiteral(f.id)},`);
  }
  lines.push(`} as const;`);
  lines.push('');

  lines.push(`export interface ${tName}Record {`);
  for (const f of table.fields) {
    const fname = requireSafeIdent(f.name, `field.${f.name}`);
    const ty = fieldTsType(f);
    lines.push(`  ${fname}: ${f.nullable ? `${ty} | null` : ty};`);
  }
  lines.push(`}`);
  lines.push('');

  lines.push(`export interface ${tName}Create {`);
  for (const f of table.fields) {
    const fname = requireSafeIdent(f.name, `field.${f.name}`);
    const ty = fieldTsType(f);
    const opt = optionalOnCreate(f) || pkSet.has(f.id);
    if (opt) {
      lines.push(`  ${fname}?: ${f.nullable ? `${ty} | null` : ty};`);
    } else {
      lines.push(`  ${fname}: ${ty};`);
    }
  }
  lines.push(`}`);
  lines.push('');

  lines.push(`export interface ${tName}Patch {`);
  for (const f of table.fields) {
    if (pkSet.has(f.id)) continue; // PK not patchable
    const fname = requireSafeIdent(f.name, `field.${f.name}`);
    const ty = fieldTsType(f);
    lines.push(`  ${fname}?: ${f.nullable ? `${ty} | null` : ty};`);
  }
  lines.push(`}`);
  lines.push('');

  lines.push(`export interface ${tName}Filter {`);
  for (const f of table.fields) {
    const fname = requireSafeIdent(f.name, `field.${f.name}`);
    const ty = fieldTsType(f);
    lines.push(`  ${fname}?: ${f.nullable ? `${ty} | null` : ty};`);
  }
  lines.push(`}`);
  lines.push('');
}

function jsonSchemaToTsType(schema: { readonly [key: string]: unknown }, path: string): string {
  const t = schema['type'];
  if (t === 'string') {
    if (Array.isArray(schema['enum'])) {
      return (schema['enum'] as unknown[])
        .map((v) => (typeof v === 'string' ? tsStringLiteral(v) : 'never'))
        .join(' | ');
    }
    return 'string';
  }
  if (t === 'number' || t === 'integer') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t === 'null') return 'null';
  if (t === 'array') {
    const items = schema['items'];
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      return `readonly (${jsonSchemaToTsType(items as { readonly [key: string]: unknown }, path)})[]`;
    }
    return 'readonly unknown[]';
  }
  if (t === 'object' || schema['properties']) {
    const props = (schema['properties'] ?? {}) as Record<
      string,
      { readonly [key: string]: unknown }
    >;
    const required = new Set(
      Array.isArray(schema['required']) ? (schema['required'] as string[]) : [],
    );
    const keys = Object.keys(props).sort();
    if (keys.length === 0) return 'Record<string, unknown>';
    const parts: string[] = [];
    for (const key of keys) {
      const ident = sanitizeIdentifier(key);
      if (ident === null) {
        // Use quoted property name via mapped style — reject unsafe keys entirely.
        throw new Error(`identifier-unsafe JSON Schema property ${JSON.stringify(key)} at ${path}`);
      }
      const opt = required.has(key) ? '' : '?';
      parts.push(`${ident}${opt}: ${jsonSchemaToTsType(props[key]!, `${path}.${key}`)}`);
    }
    return `{ ${parts.join('; ')} }`;
  }
  // anyOf / oneOf simplified
  if (Array.isArray(schema['anyOf'])) {
    return (schema['anyOf'] as { readonly [key: string]: unknown }[])
      .map((s, i) => jsonSchemaToTsType(s, `${path}.anyOf[${i}]`))
      .join(' | ');
  }
  return 'unknown';
}

function generateFunctionsFile(manifest: AppManifest, header: string): GeneratedFile {
  const lines: string[] = [header, ''];
  lines.push(`import type { JsonValue } from './_shared.js';`);
  lines.push('');

  const sorted = [...manifest.provides.functions].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  for (const fn of sorted) {
    const ident = requireSafeIdent(fn.id.replace(/\./g, '_'), `functions.${fn.id}`);
    const inputType = jsonSchemaToTsType(fn.inputSchema, `functions.${fn.id}.input`);
    const outputType = jsonSchemaToTsType(fn.outputSchema, `functions.${fn.id}.output`);
    lines.push(`export type ${ident}Input = ${inputType};`);
    lines.push(`export type ${ident}Output = ${outputType};`);
    lines.push(`export type ${ident}Client = (input: ${ident}Input) => Promise<${ident}Output>;`);
    lines.push(`export const ${ident}Id = ${tsStringLiteral(fn.id)} as const;`);
    lines.push(`export const ${ident}Version = ${tsStringLiteral(fn.version)} as const;`);
    lines.push('');
  }

  lines.push(`export interface FunctionClients {`);
  for (const fn of sorted) {
    const ident = requireSafeIdent(fn.id.replace(/\./g, '_'), `functions.${fn.id}`);
    const prop = requireSafeIdent(fn.id.replace(/\./g, '_'), `functions.${fn.id}`);
    lines.push(`  ${prop}: ${ident}Client;`);
  }
  lines.push(`}`);
  lines.push('');

  return { path: 'functions.ts', content: lines.join('\n') };
}

function generateEventsFile(manifest: AppManifest, header: string): GeneratedFile {
  const lines: string[] = [header, ''];
  const sorted = [...manifest.provides.events].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  if (sorted.length === 0) {
    lines.push(`export type NoEvents = never;`);
    lines.push('');
    return { path: 'events.ts', content: lines.join('\n') };
  }

  for (const ev of sorted) {
    const ident = requireSafeIdent(ev.id.replace(/\./g, '_'), `events.${ev.id}`);
    const payloadType = jsonSchemaToTsType(ev.payloadSchema, `events.${ev.id}.payload`);
    lines.push(`export type ${ident}Payload = ${payloadType};`);
    lines.push(`export const ${ident}Id = ${tsStringLiteral(ev.id)} as const;`);
    lines.push(`export const ${ident}Version = ${tsStringLiteral(ev.version)} as const;`);
    lines.push('');
  }

  return { path: 'events.ts', content: lines.join('\n') };
}

function generateInterfacesFile(manifest: AppManifest, header: string): GeneratedFile {
  const lines: string[] = [header, ''];
  const sorted = [...manifest.provides.interfaces].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const allSlots: string[] = [];
  for (const iface of sorted) {
    const ident = requireSafeIdent(iface.id.replace(/\./g, '_'), `interfaces.${iface.id}`);
    const slots = iface.surfaceSlots.map((s) => {
      requireSafeIdent(s, `interfaces.${iface.id}.slots`);
      allSlots.push(s);
      return tsStringLiteral(s);
    });
    lines.push(`export const ${ident}Id = ${tsStringLiteral(iface.id)} as const;`);
    lines.push(`export type ${ident}Slots = ${slots.length > 0 ? slots.join(' | ') : 'never'};`);
    if (iface.contextSchema !== undefined) {
      lines.push(
        `export type ${ident}Context = ${jsonSchemaToTsType(iface.contextSchema, `interfaces.${iface.id}.context`)};`,
      );
    }
    const slotActions = (iface.slots ?? []).flatMap((s) => s.actions.map((a) => a.id));
    if (slotActions.length > 0) {
      lines.push(
        `export type ${ident}SlotActions = ${[...new Set(slotActions)]
          .sort()
          .map((a) => tsStringLiteral(a))
          .join(' | ')};`,
      );
    }
    lines.push('');
  }

  const uniqueSlots = [...new Set(allSlots)].sort();
  lines.push(
    `export type SurfaceSlotName = ${
      uniqueSlots.length > 0 ? uniqueSlots.map((s) => tsStringLiteral(s)).join(' | ') : 'never'
    };`,
  );
  lines.push('');

  return { path: 'interfaces.ts', content: lines.join('\n') };
}

function generateCapabilitiesFile(
  capabilities: readonly CapabilityRequirement[] | readonly KnownCapabilityId[],
  header: string,
): GeneratedFile {
  const ids: string[] = [];
  for (const c of capabilities) {
    if (typeof c === 'string') ids.push(c);
    else ids.push(c.id);
  }
  const unique = [...new Set(ids)].sort();
  for (const id of unique) {
    requireSafeIdent(id.replace(/-/g, '_'), `capabilities.${id}`);
  }
  const lines: string[] = [header, ''];
  lines.push(
    `export type DeclaredCapability = ${
      unique.length > 0 ? unique.map((s) => tsStringLiteral(s)).join(' | ') : 'never'
    };`,
  );
  lines.push(`export const declaredCapabilities = [`);
  for (const id of unique) {
    lines.push(`  ${tsStringLiteral(id)},`);
  }
  lines.push(`] as const;`);
  lines.push('');
  return { path: 'capabilities.ts', content: lines.join('\n') };
}

function generateShared(header: string): GeneratedFile {
  const lines = [
    header,
    '',
    `export type ExactDecimal = string & { readonly __brand: 'ExactDecimal' };`,
    `export type WireBigInt = string & { readonly __brand: 'WireBigInt' };`,
    `export type JsonValue =`,
    `  | string`,
    `  | number`,
    `  | boolean`,
    `  | null`,
    `  | JsonValue[]`,
    `  | { readonly [key: string]: JsonValue };`,
    '',
  ];
  return { path: '_shared.ts', content: lines.join('\n') };
}

function generateIndex(
  files: readonly GeneratedFile[],
  header: string,
  manifest: AppManifest,
): GeneratedFile {
  const lines: string[] = [header, ''];
  lines.push(`export type { ExactDecimal, WireBigInt, JsonValue } from './_shared.js';`);
  lines.push(`export * from './functions.js';`);
  lines.push(`export * from './events.js';`);
  lines.push(`export * from './interfaces.js';`);
  lines.push(`export * from './capabilities.js';`);
  for (const f of files) {
    if (f.path.startsWith('schemas/')) {
      const mod = f.path.replace(/\.ts$/, '.js');
      lines.push(`export * from ${tsStringLiteral('./' + mod)};`);
    }
  }
  lines.push('');
  lines.push(`export const appId = ${tsStringLiteral(manifest.id)} as const;`);
  lines.push(`export const appVersion = ${tsStringLiteral(manifest.version)} as const;`);
  lines.push('');
  return { path: 'index.ts', content: lines.join('\n') };
}

/**
 * Deterministic TypeScript source generation from a locked manifest + SchemaIR set.
 * Generated code uses LF endings, stable ordering, and a header with the inputs digest.
 */
export async function generateTypes(input: GenerateTypesInput): Promise<GenerateTypesResult> {
  const capabilities = input.capabilities;
  const dependencyContracts = input.dependencyContracts ?? [];

  const inputsPayload = {
    manifest: input.manifest,
    schemas: [...input.schemas]
      .map((s) => ({ id: s.id, version: s.version, tables: s.tables }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    dependencyContracts: [...dependencyContracts].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    capabilities: [...capabilities]
      .map((c) => {
        if (typeof c === 'string') return { id: c };
        return c.minProtocol !== undefined
          ? { id: c.id, minProtocol: c.minProtocol }
          : { id: c.id };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  const inputsDigest = await digestJson(inputsPayload);

  const header = [
    `/**`,
    ` * @generated`,
    ` * DO NOT EDIT — regenerate with generateTypes().`,
    ` * inputsDigest: ${inputsDigest}`,
    ` */`,
  ].join('\n');

  const files: GeneratedFile[] = [];
  files.push(generateShared(header));

  const schemasSorted = [...input.schemas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const ir of schemasSorted) {
    // Cross-check schema is listed in manifest provides (or dependency)
    const provided = input.manifest.provides.schemas.some((s) => s.id === ir.id);
    const dep = input.manifest.dependencies.schemas.some((s) => s.id === ir.id);
    if (!provided && !dep) {
      // Still generate, but schema aliases in manifest should be unique — already validated
    }
    files.push(generateSchemaFile(ir, header));
  }

  files.push(generateFunctionsFile(input.manifest, header));
  files.push(generateEventsFile(input.manifest, header));
  files.push(generateInterfacesFile(input.manifest, header));
  files.push(generateCapabilitiesFile(capabilities, header));
  files.push(generateIndex(files, header, input.manifest));

  // Stable file order by path
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Normalize to LF (already) and ensure trailing newline
  const normalized = files.map((f) => ({
    path: f.path,
    content: f.content.replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n',
  }));

  const digest = await digestJson(normalized);

  return freezeDeep({
    files: normalized,
    digest,
    inputsDigest,
  }) as GenerateTypesResult;
}

export interface CheckGeneratedResult {
  readonly ok: boolean;
  readonly stale: boolean;
  readonly reason?: string;
}

/**
 * Detect STALE generation: every file header must carry `currentInputsDigest`.
 */
export function checkGenerated(
  files: readonly GeneratedFile[],
  currentInputsDigest: string,
): CheckGeneratedResult {
  if (files.length === 0) {
    return { ok: false, stale: true, reason: 'no generated files' };
  }
  for (const file of files) {
    const match = /inputsDigest:\s*(sha256:[0-9a-f]{64})/.exec(file.content);
    if (!match) {
      return {
        ok: false,
        stale: true,
        reason: `missing inputsDigest header in ${file.path}`,
      };
    }
    if (match[1] !== currentInputsDigest) {
      return {
        ok: false,
        stale: true,
        reason: `stale inputsDigest in ${file.path}: expected ${currentInputsDigest}, found ${match[1]}`,
      };
    }
  }
  return { ok: true, stale: false };
}
