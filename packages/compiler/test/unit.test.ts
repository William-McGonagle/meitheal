import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_VERSION,
  assertSafeRelativePath,
  CompilerError,
  diagnostic,
  GENERATED_RELATIVE_DIR,
  getCompilerVersion,
  getNodePermissionInfo,
  isTrustApproval,
  isWindowsReservedName,
  NODE_PERMISSION_SUPPORTED,
  PORTABILITY_RULES,
  PRIVILEGED_PACKAGE_PATTERNS,
} from '../src/index.js';
import { sha256Sync as hashSync } from '../src/hash.js';
import { buildUstarTar, inspectArchive } from '../src/archive.js';
import { FORBIDDEN_NODE_BUILTINS } from '../src/constants.js';
import { analyzeMetafilePortability } from '../src/portability.js';

describe('constants and public docs surface', () => {
  it('exports artifact version 1', () => {
    expect(ARTIFACT_VERSION).toBe(1);
  });

  it('uses generated/platform for typegen', () => {
    expect(GENERATED_RELATIVE_DIR).toBe('generated/platform');
  });

  it('reports compiler version', () => {
    expect(getCompilerVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('lists portability rule ids', () => {
    expect(PORTABILITY_RULES.NODE_BUILTIN).toBe('PORTABILITY_NODE_BUILTIN');
    expect(PORTABILITY_RULES.NATIVE_ADDON).toBe('PORTABILITY_NATIVE_ADDON');
    expect(PORTABILITY_RULES.NATIVE_PACKAGE).toBe('PORTABILITY_NATIVE_PACKAGE');
    expect(PORTABILITY_RULES.UNSAFE_PATTERN).toBe('PORTABILITY_UNSAFE_PATTERN');
    expect(PORTABILITY_RULES.DYNAMIC_REQUIRE).toBe('PORTABILITY_DYNAMIC_REQUIRE');
    expect(PORTABILITY_RULES.PRIVILEGED_IMPORT).toBe('PRIVILEGED_IMPORT');
  });

  it('marks privileged package patterns', () => {
    expect(PRIVILEGED_PACKAGE_PATTERNS.some((r) => r.test('@meitheal/core'))).toBe(true);
    expect(PRIVILEGED_PACKAGE_PATTERNS.some((r) => r.test('@meitheal/adapter-sqlite'))).toBe(true);
    expect(PRIVILEGED_PACKAGE_PATTERNS.some((r) => r.test('@meitheal/compiler'))).toBe(true);
    expect(PRIVILEGED_PACKAGE_PATTERNS.some((r) => r.test('@meitheal/manifest'))).toBe(false);
  });

  it('documents node permission support', () => {
    expect(NODE_PERMISSION_SUPPORTED).toBe(true);
    expect(getNodePermissionInfo().supported).toBe(true);
  });

  it('forbids key node builtins', () => {
    expect(FORBIDDEN_NODE_BUILTINS.has('fs')).toBe(true);
    expect(FORBIDDEN_NODE_BUILTINS.has('child_process')).toBe(true);
    expect(FORBIDDEN_NODE_BUILTINS.has('worker_threads')).toBe(true);
    expect(FORBIDDEN_NODE_BUILTINS.has('vm')).toBe(true);
  });
});

describe('paths helpers', () => {
  it('assertSafeRelativePath normalizes', () => {
    expect(assertSafeRelativePath('a/b/c', 't')).toBe('a/b/c');
  });

  it('assertSafeRelativePath rejects empty', () => {
    expect(() => assertSafeRelativePath('', 't')).toThrow(CompilerError);
  });

  it('isWindowsReservedName detects CON/NUL', () => {
    expect(isWindowsReservedName('NUL')).toBe(true);
    expect(isWindowsReservedName('con.txt')).toBe(true);
    expect(isWindowsReservedName('readme')).toBe(false);
  });
});

describe('errors', () => {
  it('builds diagnostics with optional fields', () => {
    const d = diagnostic('error', 'X', 'msg', { file: 'a.ts', line: 1, ruleId: 'R' });
    expect(d.file).toBe('a.ts');
    expect(d.line).toBe(1);
    expect(d.ruleId).toBe('R');
  });

  it('CompilerError carries diagnostics', () => {
    const err = new CompilerError('VALIDATION_FAILED', 'boom', {
      diagnostics: [diagnostic('error', 'C', 'm')],
    });
    expect(err.diagnostics).toHaveLength(1);
    expect(err.code).toBe('VALIDATION_FAILED');
  });
});

describe('hash', () => {
  it('sha256Sync is deterministic', () => {
    expect(hashSync('abc')).toBe(hashSync('abc'));
    expect(hashSync('abc')).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('sha256Sync differs for different inputs', () => {
    expect(hashSync('abc')).not.toBe(hashSync('abd'));
  });
});

describe('isTrustApproval', () => {
  it('rejects plain objects', () => {
    expect(isTrustApproval({})).toBe(false);
    expect(isTrustApproval(true)).toBe(false);
    expect(isTrustApproval(null)).toBe(false);
  });
});

describe('archive builder edge cases', () => {
  it('inspects directories', () => {
    const tar = buildUstarTar([{ path: 'd/', typeflag: '5' }]);
    const plan = inspectArchive(tar);
    expect(plan.ok).toBe(true);
    expect(plan.entries[0]?.kind).toBe('directory');
  });

  it('rejects pax headers', () => {
    const tar = buildUstarTar([{ path: 'pax', typeflag: 'x' }]);
    expect(inspectArchive(tar).ok).toBe(false);
  });

  it('rejects fifo', () => {
    const tar = buildUstarTar([{ path: 'fifo', typeflag: '6' }]);
    expect(inspectArchive(tar).ok).toBe(false);
  });
});

describe('metafile portability analysis', () => {
  it('flags node builtins in metafile', () => {
    const diags = analyzeMetafilePortability({
      inputs: {
        'src/a.ts': {
          bytes: 10,
          imports: [{ path: 'node:fs', kind: 'import-statement', external: true }],
        },
      },
      outputs: {},
    });
    expect(diags.some((d) => d.ruleId === PORTABILITY_RULES.NODE_BUILTIN)).toBe(true);
  });

  it('flags .node addons in metafile', () => {
    const diags = analyzeMetafilePortability({
      inputs: {
        'src/a.ts': {
          bytes: 10,
          imports: [{ path: './x.node', kind: 'import-statement', external: false }],
        },
      },
      outputs: {},
    });
    expect(diags.some((d) => d.ruleId === PORTABILITY_RULES.NATIVE_ADDON)).toBe(true);
  });

  it('flags privileged imports in metafile', () => {
    const diags = analyzeMetafilePortability({
      inputs: {
        'src/a.ts': {
          bytes: 10,
          imports: [{ path: '@meitheal/testkit', kind: 'import-statement', external: true }],
        },
      },
      outputs: {},
    });
    expect(diags.some((d) => d.ruleId === PORTABILITY_RULES.PRIVILEGED_IMPORT)).toBe(true);
  });
});
