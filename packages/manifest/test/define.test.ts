import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  defineApp,
  defineEvent,
  defineFunction,
  defineInterface,
  defineWorkflowRef,
  isDeepFrozen,
  ManifestAuthoringError,
} from '../src/index.js';
import { sampleApp, sampleFunction, sampleSchema } from './helpers.js';

describe('defineFunction', () => {
  it('creates a frozen branded definition', () => {
    const fn = sampleFunction();
    expect(fn.__brand).toBe('FunctionDefinition');
    expect(isDeepFrozen(fn.access)).toBe(true);
    expect(typeof fn.handler).toBe('function');
  });

  it('rejects invalid id / version', () => {
    expect(() =>
      defineFunction({
        id: 'Bad_Id',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        handler: async () => ({}),
      }),
    ).toThrow(ManifestAuthoringError);
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: 'v1',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        handler: async () => ({}),
      }),
    ).toThrow(ManifestAuthoringError);
  });

  it('rejects reserved-looking / invalid slug ids', () => {
    expect(() =>
      defineFunction({
        id: '_platform_.x',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        handler: async () => ({}),
      }),
    ).toThrow(/slug|reserved/);
  });

  it('rejects unknown capability', () => {
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        requires: [{ id: 'telepathy' as 'db' }],
        handler: async () => ({}),
      }),
    ).toThrow(/unknown capability/);
  });

  it('rejects duplicate error codes and bad grammar', () => {
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        errors: ['NOT_FOUND', 'NOT_FOUND'],
        handler: async () => ({}),
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [] },
        errors: ['notFound'],
        handler: async () => ({}),
      }),
    ).toThrow(/UPPER_SNAKE/);
  });

  it('rejects invalid grant resource', () => {
    expect(() =>
      defineFunction({
        id: 'notes.create',
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [{ resource: 'crm.customers', operations: ['read'] }] },
        handler: async () => ({}),
      }),
    ).toThrow(/invalid resource/);
  });
});

describe('defineEvent / defineInterface / defineWorkflowRef', () => {
  it('defines an event', () => {
    const ev = defineEvent({
      id: 'notes.created',
      version: '1.0.0',
      payload: z.object({ id: z.string() }),
    });
    expect(ev.__brand).toBe('EventDefinition');
  });

  it('rejects surface-slot without slots', () => {
    expect(() =>
      defineInterface({
        id: 'notes.panel',
        version: '1.0.0',
        kind: 'surface-slot',
      }),
    ).toThrow(/surfaceSlots/);
  });

  it('rejects function-set without functions', () => {
    expect(() =>
      defineInterface({
        id: 'notes.api',
        version: '1.0.0',
        kind: 'function-set',
      }),
    ).toThrow(/functions/);
  });

  it('defines function-set interface', () => {
    const iface = defineInterface({
      id: 'notes.api',
      version: '1.0.0',
      kind: 'function-set',
      functions: [{ id: 'notes.create', versionRange: '^1.0.0' }],
    });
    expect(iface.functions).toHaveLength(1);
  });

  it('rejects invalid interface range', () => {
    expect(() =>
      defineInterface({
        id: 'notes.api',
        version: '1.0.0',
        kind: 'function-set',
        functions: [{ id: 'notes.create', versionRange: '^1 || ^2' }],
      }),
    ).toThrow(/version range/);
  });

  it('defines workflow ref with event trigger', () => {
    const wf = defineWorkflowRef({
      id: 'notes.followup',
      version: '1.0.0',
      triggers: [{ kind: 'manual' }],
    });
    expect(wf.__brand).toBe('WorkflowRefDefinition');
  });

  it('rejects workflow without triggers', () => {
    expect(() =>
      defineWorkflowRef({
        id: 'notes.followup',
        version: '1.0.0',
        triggers: [],
      }),
    ).toThrow(/trigger/);
  });
});

describe('defineApp', () => {
  it('creates a frozen app definition', () => {
    const app = sampleApp();
    expect(app.__brand).toBe('AppDefinition');
    expect(isDeepFrozen(app)).toBe(true);
  });

  it('rejects invalid app id / sdk range', () => {
    expect(() =>
      defineApp({
        id: 'Bad',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(ManifestAuthoringError);
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '*',
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/sdk/);
  });

  it('rejects unknown capability at app level', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        requires: [{ id: 'quantum' as 'db' }],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/unknown capability/);
  });

  it('rejects secret with default', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        configuration: [
          { key: 'token', type: 'string', required: true, secret: true, default: 'x' },
        ],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/secret/);
  });

  it('rejects path traversal in entry points', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: '../escape.ts' },
      }),
    ).toThrow(/entry path/);
  });

  it('rejects duplicate function ids', () => {
    const a = sampleFunction({ id: 'notes.create' });
    const b = sampleFunction({ id: 'notes.create' });
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        functions: [a, b],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/duplicate/);
  });

  it('rejects non-defineFunction entries', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        functions: [{ id: 'x.y', version: '1.0.0' } as never],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/define\*/);
  });

  it('accepts schemas from defineSchema', () => {
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      schemas: [sampleSchema()],
      entryPoints: { backend: 'src/main.ts', migrations: [] },
    });
    expect(app.schemas).toHaveLength(1);
  });

  it('accepts additive views declarations', () => {
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      views: [{ id: 'notes.board', title: 'Notes', navLabel: 'Board' }],
      entryPoints: { backend: 'a.ts' },
    });
    expect(app.views).toEqual([{ id: 'notes.board', title: 'Notes', navLabel: 'Board' }]);
  });

  it('rejects duplicate or invalid view ids', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        views: [
          { id: 'notes.board', title: 'A' },
          { id: 'notes.board', title: 'B' },
        ],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        views: [{ id: 'Bad_Id', title: 'A' }],
        entryPoints: { backend: 'a.ts' },
      }),
    ).toThrow(/invalid view id/);
  });

  it('rejects invalid provenance digest', () => {
    expect(() =>
      defineApp({
        id: 'good.app',
        name: 'X',
        version: '1.0.0',
        sdk: '^0.0.0',
        entryPoints: { backend: 'a.ts' },
        provenance: { sourceDigest: 'md5:abc' },
      }),
    ).toThrow(/sourceDigest/);
  });
});
