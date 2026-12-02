import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  approveTrust,
  buildArtifact,
  checkProjectGenerated,
  compileApp,
  CompilerError,
  extractManifest,
  generateProjectTypes,
  PORTABILITY_RULES,
  resolveProject,
  verifyArtifact,
} from '../src/index.js';
import { makeTempProject, scaffoldMinimalApp } from './helpers.js';
import { canonicalizeSchema, defineSchema, table, t } from '@meitheal/schema';

async function prepareCompiledProject(name: string) {
  const dir = makeTempProject(name);
  scaffoldMinimalApp(dir);
  const project = resolveProject(dir);
  const trust = await approveTrust({ projectDir: dir, reason: `compile ${name}` });
  const extracted = await extractManifest(project, { trusted: trust, timeoutMs: 60_000 });
  const schemas =
    extracted.schemas.length > 0
      ? extracted.schemas
      : [
          canonicalizeSchema(
            defineSchema({
              id: 'notes.schema',
              version: '1.0.0',
              tables: {
                notes: table('notes', {
                  id: 'tbl_note',
                  primaryKey: ['fld_id'],
                  fields: {
                    id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
                    content: t.text({ id: 'fld_content' }),
                  },
                }),
              },
            }),
          ),
        ];
  const gen = await generateProjectTypes(project, {
    manifest: extracted.manifest,
    schemas,
  });
  return { dir, project, manifest: extracted.manifest, schemas, gen };
}

describe('compileApp', () => {
  it('compiles a minimal app successfully', async () => {
    const { project, manifest, schemas } = await prepareCompiledProject('compile-ok');
    const result = await compileApp(project, {
      manifest,
      schemas,
      skipTypecheck: false,
    });
    expect(result.ok).toBe(true);
    expect(result.backend.text.length).toBeGreaterThan(0);
    expect(result.metafile).toBeDefined();
  }, 60_000);

  it('is deterministic for the same sources', async () => {
    const { project, manifest, schemas } = await prepareCompiledProject('compile-det');
    const a = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const b = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    expect(a.backend.text).toBe(b.backend.text);
  }, 60_000);

  it('fails typecheck on broken TypeScript', async () => {
    const { project, manifest, schemas, dir } = await prepareCompiledProject('compile-tsc');
    writeFileSync(join(dir, 'backend.ts'), ' cons broken = :\n', 'utf8');
    await expect(
      compileApp(project, { manifest, schemas, skipTypecheck: false }),
    ).rejects.toBeInstanceOf(CompilerError);
  }, 60_000);

  it('rejects forbidden node builtin imports', async () => {
    const { project, manifest, schemas, dir } = await prepareCompiledProject('compile-fs');
    writeFileSync(
      join(dir, 'backend.ts'),
      `import fs from 'node:fs';\nexport const x = fs;\n`,
      'utf8',
    );
    await expect(
      compileApp(project, { manifest, schemas, skipTypecheck: true }),
    ).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ ruleId: PORTABILITY_RULES.NODE_BUILTIN }),
      ]),
    });
  }, 60_000);

  it('rejects native .node addon imports', async () => {
    const { project, manifest, schemas, dir } = await prepareCompiledProject('compile-nodeaddon');
    writeFileSync(
      join(dir, 'backend.ts'),
      `import addon from './native.node';\nexport const x = addon;\n`,
      'utf8',
    );
    writeFileSync(join(dir, 'native.node'), Buffer.from([0]), 'utf8');
    await expect(compileApp(project, { manifest, schemas, skipTypecheck: true })).rejects.toThrow();
  }, 60_000);

  it('rejects privileged @meitheal/compiler import', async () => {
    const { project, manifest, schemas, dir } = await prepareCompiledProject('compile-priv');
    writeFileSync(
      join(dir, 'backend.ts'),
      `import { resolveProject } from '@meitheal/compiler';\nexport const x = resolveProject;\n`,
      'utf8',
    );
    await expect(
      compileApp(project, { manifest, schemas, skipTypecheck: true }),
    ).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ ruleId: PORTABILITY_RULES.PRIVILEGED_IMPORT }),
      ]),
    });
  }, 60_000);

  it('fails when generated types are stale', async () => {
    const { project, manifest, schemas, dir } = await prepareCompiledProject('compile-stale');
    writeFileSync(
      join(dir, 'generated', 'platform', 'functions.ts'),
      '/**\n * @generated\n * inputsDigest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n */\nexport {}\n',
      'utf8',
    );
    await expect(compileApp(project, { manifest, schemas })).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'GENERATED_STALE' })]),
    });
  }, 60_000);

  it('checkProjectGenerated reports ok after generate', async () => {
    const { project, manifest, schemas } = await prepareCompiledProject('gen-check');
    const check = await checkProjectGenerated(project, { manifest, schemas });
    expect(check.ok).toBe(true);
    expect(check.stale).toBe(false);
  }, 60_000);
});

describe('buildArtifact + verifyArtifact', () => {
  it('builds a verifiable artifact', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-ok');
    const compiled = await compileApp(project, {
      manifest,
      schemas,
      skipTypecheck: true,
    });
    const outDir = join(project.rootDir, 'artifact-out');
    const desc = await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
      sourceDateEpoch: 1_700_000_000,
    });
    expect(desc.digest.startsWith('sha256:')).toBe(true);
    expect(desc.artifact.artifactVersion).toBe(1);
    expect(desc.artifact.provenance.sourceDateEpoch).toBe(1_700_000_000);
    const verified = await verifyArtifact(outDir);
    expect(verified.ok).toBe(true);
    expect(verified.digest).toBe(desc.digest);
  }, 60_000);

  it('produces reproducible digests', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-repro');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    // Artifact outs must stay outside the project tree so sourceDigest stays stable.
    const base = makeTempProject('artifact-repro-outs');
    const out1 = join(base, 'art1');
    const out2 = join(base, 'art2');
    const a = await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir: out1,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
      sourceDateEpoch: 42,
    });
    const b = await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir: out2,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
      sourceDateEpoch: 42,
    });
    expect(a.digest).toBe(b.digest);
  }, 60_000);

  it('refuses to overwrite a different digest', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-imm');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const outDir = join(project.rootDir, 'art-imm');
    await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
      sourceDateEpoch: 1,
    });
    // Tamper compile output text to force different digest
    const compiled2 = {
      ...compiled,
      backend: { ...compiled.backend, text: compiled.backend.text + '\n/* change */\n' },
    };
    await expect(
      buildArtifact({
        project,
        manifest,
        compile: compiled2,
        outDir,
        schemas,
        typegenInputsDigest: gen.inputsDigest,
        sourceDateEpoch: 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  }, 60_000);

  it('verifyArtifact detects tampered file', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-tamper');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const outDir = join(project.rootDir, 'art-tamper');
    await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
    });
    writeFileSync(join(outDir, 'backend.js'), 'tampered', 'utf8');
    const v = await verifyArtifact(outDir);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /hash mismatch|size mismatch/i.test(e))).toBe(true);
  }, 60_000);

  it('verifyArtifact detects extra file', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-extra');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const outDir = join(project.rootDir, 'art-extra');
    await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
    });
    writeFileSync(join(outDir, 'evil.js'), 'x', 'utf8');
    const v = await verifyArtifact(outDir);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /extra file/i.test(e))).toBe(true);
  }, 60_000);

  it('verifyArtifact tolerates only the store marker at the artifact root', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-marker');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const outDir = join(project.rootDir, 'art-marker');
    await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
    });
    // `storeArtifactTree` writes `<root>/.artifact`; an installed artifact must still verify.
    writeFileSync(join(outDir, '.artifact'), 'sha256:marker', 'utf8');
    expect((await verifyArtifact(outDir)).ok).toBe(true);
    // A nested file of the same name is NOT the marker.
    mkdirSync(join(outDir, 'sub'), { recursive: true });
    writeFileSync(join(outDir, 'sub', '.artifact'), 'x', 'utf8');
    const v = await verifyArtifact(outDir);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /extra file: sub\/\.artifact/.test(e))).toBe(true);
  }, 60_000);

  it('verifyArtifact detects missing file', async () => {
    const { project, manifest, schemas, gen } = await prepareCompiledProject('artifact-missing');
    const compiled = await compileApp(project, { manifest, schemas, skipTypecheck: true });
    const outDir = join(project.rootDir, 'art-missing');
    const desc = await buildArtifact({
      project,
      manifest,
      compile: compiled,
      outDir,
      schemas,
      typegenInputsDigest: gen.inputsDigest,
    });
    const { unlinkSync } = await import('node:fs');
    unlinkSync(join(outDir, 'backend.js'));
    const v = await verifyArtifact(outDir);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /missing file/i.test(e))).toBe(true);
    expect(desc.digest.startsWith('sha256:')).toBe(true);
  }, 60_000);
});
