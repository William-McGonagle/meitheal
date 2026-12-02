import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  defineApp,
  defineFunction,
  defineInterface,
  MAX_FUNCTIONS,
  MAX_GRANTS,
  ManifestAuthoringError,
  parseBoundedRange,
  sanitizeIdentifier,
  validateManifest,
} from '../src/index.js';

describe('hostile / edge limits', () => {
  it('rejects oversized grants list', () => {
    const grants = Array.from({ length: MAX_GRANTS + 1 }, (_, i) => ({
      resource: 'db/notes' as const,
      operations: ['read' as const],
      // make unique via resource — actually same resource is ok for parse, but count matters
      ...(i >= 0 ? {} : {}),
    }));
    // parseManifestGrants is used via defineApp
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        grants,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/grants exceed/);
  });

  it('rejects oversized functions list', () => {
    const functions = Array.from({ length: MAX_FUNCTIONS + 1 }, (_, i) =>
      defineFunction({
        id: `fn.item${i}`,
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        handler: async () => ({}),
      }),
    );
    // Function ids must be valid slugs — fn.item0 is ok
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        functions,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/exceed/);
  });

  it('rejects forbidden prototype keys in configuration', () => {
    const entry: Record<string, unknown> = {
      key: 'ok',
      type: 'string',
      required: false,
      secret: false,
    };
    Object.defineProperty(entry, 'constructor', {
      value: 'Evil',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        configuration: [entry as never],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/forbidden/);
  });

  it('sanitizeIdentifier rejects quotes, newlines, comment closers, backticks, ${', () => {
    expect(sanitizeIdentifier('foo"bar')).toBeNull();
    expect(sanitizeIdentifier('foo\nbar')).toBeNull();
    expect(sanitizeIdentifier('foo*/bar')).toBeNull();
    expect(sanitizeIdentifier('foo`bar')).toBeNull();
    expect(sanitizeIdentifier('foo${bar}')).toBeNull();
    expect(sanitizeIdentifier('')).toBeNull();
    expect(sanitizeIdentifier('good_name')).toBe('good_name');
    expect(sanitizeIdentifier('123abc')).toBe('_123abc');
  });

  it('rejects invalid semver on defineApp', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '01.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(ManifestAuthoringError);
  });

  it('rejects absolute entry paths', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: '/etc/passwd' },
      }),
    ).toThrow();
  });

  it('rejects windows-style paths', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'src\\evil.ts' },
      }),
    ).toThrow();
  });

  it('rejects duplicate migration files', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts', migrations: ['001.js', '001.js'] },
      }),
    ).toThrow(/duplicate migration/);
  });

  it('rejects duplicate surface slots', () => {
    expect(() =>
      defineInterface({
        id: 'iface.x',
        version: '1.0.0',
        kind: 'surface-slot',
        surfaceSlots: ['sidebar', 'sidebar'],
      }),
    ).toThrow(/duplicate/);
  });

  it('rejects || in dependency ranges', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        dependencies: {
          apps: [{ id: 'other.app', range: '^1.0.0 || ^2.0.0' }],
        },
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/range/);
  });

  it('rejects reserved-looking / invalid slug app ids', () => {
    expect(() =>
      defineApp({
        id: '_platform_.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/slug|reserved/);
  });

  it('validateManifest rejects non-object', () => {
    expect(validateManifest(null).ok).toBe(false);
    expect(validateManifest(42).ok).toBe(false);
    expect(validateManifest('x').ok).toBe(false);
  });

  it('parseBoundedRange rejects three-token ranges', () => {
    expect(() => parseBoundedRange('>=1.0.0 <2.0.0 <3.0.0')).toThrow();
  });

  it('rejects oversized name', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'x'.repeat(200),
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/name/);
  });

  it('rejects invalid config key grammar', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        configuration: [{ key: 'Bad-Key', type: 'string', required: false, secret: false }],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/config key/);
  });

  it('rejects duplicate config keys', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        configuration: [
          { key: 'a', type: 'string', required: false, secret: false },
          { key: 'a', type: 'number', required: false, secret: false },
        ],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/duplicate config/);
  });

  it('rejects missing handler', () => {
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        handler: undefined as never,
      }),
    ).toThrow(/handler/);
  });

  it('rejects invalid operation in grant', () => {
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [{ resource: 'db/notes', operations: ['explode' as 'read'] }] },
        handler: async () => ({}),
      }),
    ).toThrow();
  });
});
