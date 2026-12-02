import { describe, expect, it } from 'vitest';
import {
  MAX_RESOLVE_REFS_KEYS,
  f,
  lit,
  planIncludes,
  q,
  queryDigest,
  querySchema,
  rejectFederatedFilter,
  resolveRelationship,
  validateQuery,
  type FieldView,
  type SchemaView,
} from '../src/index.js';
import { PlatformError } from '@meitheal/contracts';

function field(wireType: FieldView['wireType'], opts: Partial<FieldView> = {}): FieldView {
  return {
    wireType,
    nullable: opts.nullable ?? false,
    primaryKey: opts.primaryKey ?? false,
    filterable: opts.filterable ?? true,
    sortable: opts.sortable ?? true,
    ...(opts.references !== undefined ? { references: opts.references } : {}),
  };
}

const view: SchemaView = {
  tables: {
    tbl_a: {
      fields: {
        fld_id: field('text', { primaryKey: true }),
        fld_b: field('text', {
          references: { kind: 'same-db', tableId: 'tbl_b' as never, onDelete: 'restrict' },
        }),
        fld_x: field('text', {
          references: {
            kind: 'cross-db',
            schemaId: 'other',
            tableId: 'tbl_x' as never,
            onDelete: 'restrict',
          },
        }),
        fld_user: field('text', {
          references: { kind: 'platform-user', onDelete: 'restrict' },
        }),
      },
    },
    tbl_b: {
      fields: {
        fld_id: field('text', { primaryKey: true }),
        fld_name: field('text'),
      },
    },
  },
};

describe('resolveRefs AST + relationship edges', () => {
  it('accepts resolveRefs with select', () => {
    const query = q.resolveRefs('tbl_a', 'fld_b', [lit.text('1')], {
      select: ['fld_name'],
    });
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('rejects resolveRefs on non-reference field', () => {
    const r = validateQuery(
      {
        op: 'resolveRefs',
        table: 'tbl_a',
        reference: 'fld_id',
        keys: [lit.text('1')],
      },
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects platform-user resolveRefs', () => {
    const r = validateQuery(
      {
        op: 'resolveRefs',
        table: 'tbl_a',
        reference: 'fld_user',
        keys: [lit.text('1')],
      },
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects platform-user include via resolveRelationship', () => {
    expect(() => resolveRelationship(view, 'tbl_a' as never, 'fld_user' as never)).toThrow(
      PlatformError,
    );
  });

  it('MAX_RESOLVE_REFS_KEYS matches in-list bound', () => {
    expect(MAX_RESOLVE_REFS_KEYS).toBe(64);
  });

  it('rejectFederatedFilter throws CAPABILITY_UNAVAILABLE', () => {
    try {
      rejectFederatedFilter('cannot filter across databases');
      expect.fail('expected throw');
    } catch (e) {
      expect((e as PlatformError).code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });

  it('digest differs when include present vs absent', async () => {
    const a = q.findById('tbl_a', lit.text('1'));
    const b = q.findById('tbl_a', lit.text('1'), {
      include: [{ reference: 'fld_b' as never }],
    });
    expect(await queryDigest(a)).not.toBe(await queryDigest(b));
  });

  it('plans cross-db belongs-to', () => {
    const plans = planIncludes(view, 'tbl_a' as never, [{ reference: 'fld_x' as never }]);
    expect(plans[0]?.edge.kind).toBe('cross-db');
  });

  for (let i = 0; i < 12; i++) {
    it(`resolveRefs key batch slot ${i} validates`, () => {
      const keys = Array.from({ length: i + 1 }, (_, j) => lit.text(`k${j}`));
      expect(
        querySchema.safeParse({
          op: 'resolveRefs',
          table: 'tbl_a',
          reference: 'fld_b',
          keys,
        }).success,
      ).toBe(true);
    });
  }

  for (const op of ['eq', 'ne', 'lt', 'gt'] as const) {
    it(`include filter ${op} validates against target`, () => {
      const filter =
        op === 'eq' || op === 'ne'
          ? f[op]('fld_name', lit.text('x'))
          : f[op]('fld_name', lit.text('x'));
      const query = q.findMany('tbl_a', {
        include: [{ reference: 'fld_b' as never, filter }],
      });
      expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
    });
  }
});
