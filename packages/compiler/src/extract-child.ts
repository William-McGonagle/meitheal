/**
 * Trusted-side extractor entry. Spawned by {@link extractManifest} in a child process.
 *
 * Expected argv: `<bundled-app.mjs> <result.json>`
 * The bundled module must export default or named `app` = defineApp result.
 *
 * This file is Node-only and is never imported into application bundles.
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  buildManifest,
  validateManifest,
  type AppDefinition,
  type AppManifest,
  type SchemaInput,
} from '@meitheal/manifest';
import { canonicalizeSchema, type SchemaDefinition, type SchemaIR } from '@meitheal/schema';
import { canonicalizeWorkflow, type WorkflowIR } from '@meitheal/workflows';

function isAppDefinition(value: unknown): value is AppDefinition {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __brand?: unknown }).__brand === 'AppDefinition'
  );
}

function isSchemaIR(value: SchemaInput): value is SchemaIR {
  return (
    Array.isArray((value as SchemaIR).tables) &&
    !('__brand' in value && (value as SchemaDefinition).__brand === 'SchemaDefinition')
  );
}

function toSchemaIR(schema: SchemaInput): SchemaIR {
  return isSchemaIR(schema) ? schema : canonicalizeSchema(schema as SchemaDefinition);
}

async function main(): Promise<void> {
  const bundlePath = process.argv[2];
  const resultPath = process.argv[3];
  if (typeof bundlePath !== 'string' || typeof resultPath !== 'string') {
    throw new Error('usage: extract-child <bundle> <result>');
  }

  const mod: Record<string, unknown> = await import(pathToFileURL(bundlePath).href);
  const candidate = isAppDefinition(mod['default'])
    ? mod['default']
    : isAppDefinition(mod['app'])
      ? mod['app']
      : null;

  if (candidate === null) {
    throw new Error(
      'app entry must default-export or named-export `app` as a defineApp() AppDefinition',
    );
  }

  const { manifest, diagnostics } = await buildManifest(candidate);
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    const msg = validation.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
    throw new Error(`manifest validation failed: ${msg}`);
  }

  const schemas = candidate.schemas.map(toSchemaIR);

  // Full WorkflowIR (when authors wrap defineWorkflow via defineWorkflowRef) — mirrors schemas.
  // Manifest provides.workflows stays trigger-only; IR lives in contracts/workflows/*.
  const workflows: WorkflowIR[] = [];
  for (const ref of candidate.workflows) {
    if (ref.workflow !== undefined) {
      workflows.push(canonicalizeWorkflow(ref.workflow));
    }
  }

  const payload: {
    ok: true;
    manifest: AppManifest;
    schemas: SchemaIR[];
    workflows: WorkflowIR[];
    diagnostics: typeof diagnostics;
  } = {
    ok: true,
    manifest,
    schemas,
    workflows,
    diagnostics,
  };
  writeFileSync(resultPath, JSON.stringify(payload), { encoding: 'utf8', flag: 'w' });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  const failPath = process.argv[3];
  if (typeof failPath === 'string') {
    try {
      writeFileSync(failPath, JSON.stringify({ ok: false, error: message }), {
        encoding: 'utf8',
        flag: 'w',
      });
    } catch {
      // ignore secondary write failures
    }
  }
  process.stderr.write(`extract-child failed: ${message}\n`);
  process.exitCode = 1;
});
