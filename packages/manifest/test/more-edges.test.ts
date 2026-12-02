import { describe, expect, it } from 'vitest';
import { defineWorkflow } from '@meitheal/workflows';
import { z } from 'zod';
import {
  buildManifest,
  defineApp,
  defineEvent,
  defineFunction,
  defineInterface,
  defineWorkflowRef,
  freezeDeep,
  isDeepFrozen,
  isValidBoundedRange,
  KNOWN_CAPABILITY_IDS,
  MAX_EVENTS,
  MAX_INTERFACES,
  MAX_SCHEMAS,
  MAX_WORKFLOWS,
  satisfies,
  validateManifest,
} from '../src/index.js';
import { sampleApp, sampleSchema } from './helpers.js';

describe('workflow ref from WorkflowDefinition', () => {
  it('wraps a full workflow definition', () => {
    const wf = defineWorkflow({
      id: 'notes.full',
      version: '1.0.0',
      triggers: [{ kind: 'manual' }],
      entry: 'done',
      steps: {
        done: { kind: 'succeed' },
      },
    });
    const ref = defineWorkflowRef(wf);
    expect(ref.workflow).toBeDefined();
    expect(ref.id).toBe('notes.full');
  });
});

describe('freezeDeep', () => {
  it('freezes nested structures', () => {
    const v = freezeDeep({ a: { b: [1, 2] } });
    expect(isDeepFrozen(v)).toBe(true);
    expect(() => {
      (v as { a: { b: number[] } }).a.b.push(3);
    }).toThrow();
  });
});

describe('satisfies matrix', () => {
  const cases: Array<[string, string, boolean]> = [
    ['1.0.0', '1.0.0', true],
    ['1.0.1', '1.0.0', false],
    ['1.2.3', '^1.0.0', true],
    ['2.0.0', '^1.0.0', false],
    ['1.2.3', '~1.2.0', true],
    ['1.3.0', '~1.2.0', false],
    ['1.0.0', '>=1.0.0', true],
    ['0.9.0', '>=1.0.0', false],
    ['1.9.9', '<2.0.0', true],
    ['2.0.0', '<2.0.0', false],
    ['1.5.0', '>=1.0.0 <2.0.0', true],
    ['2.0.0', '>=1.0.0 <2.0.0', false],
    ['0.2.4', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['0.0.3', '^0.0.3', true],
    ['0.0.4', '^0.0.3', false],
  ];
  for (const [version, range, expected] of cases) {
    it(`${version} satisfies ${range} => ${expected}`, () => {
      expect(satisfies(version, range)).toBe(expected);
    });
  }
});

describe('isValidBoundedRange negatives', () => {
  const bad = ['', '*', 'x', '1.x.0', '^1 || ^2', ' 1.0.0', '1.0.0 ', 'v1.0.0', '=1.0.0', '1.0'];
  for (const r of bad) {
    it(`rejects ${JSON.stringify(r)}`, () => {
      expect(isValidBoundedRange(r)).toBe(false);
    });
  }
});

describe('known capabilities completeness', () => {
  it('has at least 8 capabilities', () => {
    expect(KNOWN_CAPABILITY_IDS.length).toBeGreaterThanOrEqual(8);
  });
});

describe('buildManifest invalid input', () => {
  it('returns diagnostic for non-AppDefinition', async () => {
    const { diagnostics } = await buildManifest({} as never);
    expect(diagnostics.some((d) => d.code === 'INVALID_APP_DEFINITION')).toBe(true);
  });
});

describe('event / interface limits', () => {
  it('rejects oversized events', () => {
    const events = Array.from({ length: MAX_EVENTS + 1 }, (_, i) =>
      defineEvent({
        id: `ev.n${i}`,
        version: '1.0.0',
        payload: z.object({}),
      }),
    );
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        events,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/exceed/);
  });

  it('rejects oversized interfaces', () => {
    const interfaces = Array.from({ length: MAX_INTERFACES + 1 }, (_, i) =>
      defineInterface({
        id: `iface.n${i}`,
        version: '1.0.0',
        kind: 'surface-slot',
        surfaceSlots: ['sidebar'],
      }),
    );
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        interfaces,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/exceed/);
  });

  it('rejects oversized workflows', () => {
    const workflows = Array.from({ length: MAX_WORKFLOWS + 1 }, (_, i) =>
      defineWorkflowRef({
        id: `wf.n${i}`,
        version: '1.0.0',
        triggers: [{ kind: 'manual' }],
      }),
    );
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        workflows,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/exceed/);
  });

  it('rejects oversized schemas', () => {
    const schemas = Array.from({ length: MAX_SCHEMAS + 1 }, (_, i) => {
      const base = sampleSchema();
      return { ...base, id: `schema.n${i}` };
    });
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        schemas: schemas as never,
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/exceed/);
  });
});

describe('validateManifest extras', () => {
  it('rejects invalid grant resource in provides.functions', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const dirty = structuredClone(manifest) as unknown as {
      provides: { functions: Array<{ grants: Array<{ resource: string }> }> };
    };
    dirty.provides.functions[0]!.grants[0]!.resource = 'not-a-resource';
    expect(validateManifest(dirty).ok).toBe(false);
  });

  it('accepts empty provides app', async () => {
    const app = defineApp({
      id: 'empty.app',
      name: 'Empty',
      version: '1.0.0',
      sdk: '>=0.0.0 <1.0.0',
      entryPoints: { backend: 'main.ts' },
    });
    const { manifest, diagnostics } = await buildManifest(app);
    expect(diagnostics.filter((d) => d.severity === 'error')).toHaveLength(0);
    expect(validateManifest(manifest).ok).toBe(true);
  });
});

describe('defineFunction access defaults', () => {
  it('allows empty grants', () => {
    const fn = defineFunction({
      id: 'noop.fn',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      access: { grants: [] },
      errors: ['FAILED'],
      handler: async () => ({ ok: true }),
    });
    expect(fn.errors).toEqual(['FAILED']);
  });
});
