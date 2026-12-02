import { describe, expect, it } from 'vitest';
import type { DatabaseInventoryItem, SchemaChange } from '../src/api';
import {
  classificationBadgeVariant,
  deriveBindings,
  formatDefault,
  formatFieldType,
  formatReference,
  groupDiffChanges,
  summarizeCheck,
} from '../src/schema-model';

describe('schema-model labels', () => {
  it('formats field types, defaults and references', () => {
    expect(formatFieldType({ kind: 'text' })).toBe('text');
    expect(formatFieldType({ kind: 'decimal', precision: 12, scale: 2 })).toBe('decimal(12,2)');
    expect(formatFieldType({ kind: 'enum', values: ['a', 'b'] })).toBe('enum(a, b)');

    expect(formatDefault(undefined)).toBe('—');
    expect(formatDefault({ kind: 'generated', value: 'uuid' })).toBe('generated:uuid');
    expect(formatDefault({ kind: 'literal', value: 'hi' })).toBe('"hi"');
    expect(formatDefault({ kind: 'literal', value: 3 })).toBe('3');

    expect(formatReference(undefined)).toBe('—');
    expect(formatReference({ kind: 'same-db', tableId: 'tbl_a', onDelete: 'restrict' })).toBe(
      'same-db → tbl_a (onDelete restrict)',
    );
    expect(
      formatReference({
        kind: 'cross-db',
        schemaId: 'other',
        tableId: 'tbl_b',
        onDelete: 'cascade',
      }),
    ).toBe('cross-db → other/tbl_b (onDelete cascade)');
    expect(formatReference({ kind: 'platform-user', onDelete: 'set-null' })).toBe(
      'platform-user (onDelete set-null)',
    );
  });

  it('summarizes check constraints', () => {
    expect(summarizeCheck({ kind: 'comparison', fieldId: 'fld_n', op: 'gte', value: 0 })).toBe(
      'fld_n gte 0',
    );
    expect(summarizeCheck({ kind: 'not-null', fieldId: 'fld_x' })).toBe('fld_x not null');
    expect(
      summarizeCheck({
        kind: 'and',
        children: [
          { kind: 'length', fieldId: 'fld_t', min: 1, max: 10 },
          { kind: 'in-set', fieldId: 'fld_e', values: ['a', 'b'] },
        ],
      }),
    ).toContain('all(');
  });
});

describe('groupDiffChanges / deriveBindings', () => {
  it('groups changes by classification', () => {
    const changes: SchemaChange[] = [
      { code: 'ADD_FIELD', classification: 'safe', path: 'a', preview: 'add a' },
      {
        code: 'TYPE_LOSSLESS',
        classification: 'needs-mapping',
        path: 'b',
        preview: 'widen b',
      },
      { code: 'DROP_FIELD', classification: 'breaking', path: 'c', preview: 'drop c' },
    ];
    const grouped = groupDiffChanges(changes);
    expect(grouped.safe).toHaveLength(1);
    expect(grouped.needsMapping).toHaveLength(1);
    expect(grouped.breaking).toHaveLength(1);
    expect(classificationBadgeVariant('safe')).toBe('success');
    expect(classificationBadgeVariant('needs-mapping')).toBe('warning');
    expect(classificationBadgeVariant('breaking')).toBe('error');
  });

  it('derives schema bindings from database deployments', () => {
    const databases: DatabaseInventoryItem[] = [
      {
        alias: 'crm',
        id: 'db1',
        status: 'active',
        createdAt: '2024-01-01T00:00:00.000Z',
        sizeBytes: 10,
        deployments: [
          {
            id: 'dep1',
            schemaId: 'crm.customers',
            version: '1.0.0',
            generation: 1,
            deployedAt: '2024-01-02T00:00:00.000Z',
          },
          {
            id: 'dep2',
            schemaId: 'other',
            version: '1.0.0',
            generation: 1,
            deployedAt: '2024-01-02T00:00:00.000Z',
          },
        ],
      },
      {
        alias: 'analytics',
        id: 'db2',
        status: 'active',
        createdAt: '2024-01-01T00:00:00.000Z',
        sizeBytes: null,
        deployments: [
          {
            id: 'dep3',
            schemaId: 'crm.customers',
            version: '1.1.0',
            generation: 2,
            deployedAt: '2024-02-01T00:00:00.000Z',
          },
        ],
      },
    ];
    const bindings = deriveBindings(databases, 'crm.customers');
    expect(bindings.map((b) => `${b.database}@${b.version}`)).toEqual([
      'analytics@1.1.0',
      'crm@1.0.0',
    ]);
    expect(deriveBindings(databases, 'missing')).toEqual([]);
  });
});
