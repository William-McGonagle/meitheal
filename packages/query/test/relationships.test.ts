import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  MAX_INCLUDE_DEPTH,
  collectIncludeFieldAuth,
  collectRootFieldRefs,
  f,
  includeListSchema,
  lit,
  planIncludes,
  q,
  queryDigest,
  querySchema,
  resolveRelationship,
  stripIncludes,
  validateQuery,
  type FieldView,
  type SchemaView,
} from '../src/index.js';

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

function relSchema(): SchemaView {
  return {
    tables: {
      tbl_org: {
        fields: {
          fld_org_id: field('text', { primaryKey: true }),
          fld_org_name: field('text'),
        },
      },
      tbl_customer: {
        fields: {
          fld_cust_id: field('text', { primaryKey: true }),
          fld_name: field('text'),
          fld_org_id: field('text', {
            nullable: true,
            references: {
              kind: 'same-db',
              tableId: 'tbl_org' as never,
              onDelete: 'restrict',
            },
          }),
          fld_ext_id: field('text', {
            nullable: true,
            references: {
              kind: 'cross-db',
              schemaId: 'ext.schema',
              tableId: 'tbl_ext' as never,
              onDelete: 'restrict',
            },
          }),
        },
      },
      tbl_note: {
        fields: {
          fld_note_id: field('text', { primaryKey: true }),
          fld_body: field('text'),
          fld_cust_id: field('text', {
            references: {
              kind: 'same-db',
              tableId: 'tbl_customer' as never,
              onDelete: 'cascade',
            },
          }),
        },
      },
    },
  };
}

describe('resolveRelationship', () => {
  const view = relSchema();

  it('resolves belongs-to from FK-owning table', () => {
    const edge = resolveRelationship(view, 'tbl_customer' as never, 'fld_org_id' as never);
    expect(edge.direction).toBe('belongs-to');
    expect(edge.targetTableId).toBe('tbl_org');
    expect(edge.kind).toBe('same-db');
  });

  it('resolves has-many via inverse FK field id', () => {
    const edge = resolveRelationship(view, 'tbl_customer' as never, 'fld_cust_id' as never);
    expect(edge.direction).toBe('has-many');
    expect(edge.targetTableId).toBe('tbl_note');
    expect(edge.fkOwnerTableId).toBe('tbl_note');
  });

  it('resolves cross-db belongs-to', () => {
    const edge = resolveRelationship(view, 'tbl_customer' as never, 'fld_ext_id' as never);
    expect(edge.kind).toBe('cross-db');
    expect(edge.targetSchemaId).toBe('ext.schema');
  });

  it('rejects unknown reference', () => {
    expect(() => resolveRelationship(view, 'tbl_customer' as never, 'fld_nope' as never)).toThrow(
      PlatformError,
    );
  });
});

describe('planIncludes', () => {
  const view = relSchema();

  it('plans depth-1 belongs-to', () => {
    const plans = planIncludes(view, 'tbl_customer' as never, [
      { reference: 'fld_org_id' as never },
    ]);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.edge.direction).toBe('belongs-to');
  });

  it('plans nested includes up to MAX_INCLUDE_DEPTH', () => {
    const plans = planIncludes(view, 'tbl_note' as never, [
      {
        reference: 'fld_cust_id' as never,
        include: [{ reference: 'fld_org_id' as never }],
      },
    ]);
    expect(plans).toHaveLength(2);
  });

  it('rejects cycles', () => {
    expect(() =>
      planIncludes(view, 'tbl_customer' as never, [
        {
          reference: 'fld_org_id' as never,
          include: [{ reference: 'fld_org_id' as never }],
        },
      ]),
    ).toThrow(/cycle/i);
  });

  it('rejects depth beyond MAX_INCLUDE_DEPTH via schema', () => {
    expect(MAX_INCLUDE_DEPTH).toBe(2);
    const tooDeep = {
      reference: 'fld_cust_id' as never,
      include: [
        {
          reference: 'fld_org_id' as never,
          include: [{ reference: 'fld_org_id' as never }],
        },
      ],
    };
    expect(includeListSchema.safeParse([tooDeep]).success).toBe(false);
  });
});

describe('validateQuery includes', () => {
  const view = relSchema();

  it('type-checks include select against target table', () => {
    const query = q.findById('tbl_customer', lit.text('c1'), {
      include: [
        {
          reference: 'fld_org_id' as never,
          select: ['fld_org_name' as never],
        },
      ],
    });
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('rejects unknown field on include target', () => {
    const query = q.findById('tbl_customer', lit.text('c1'), {
      include: [
        {
          reference: 'fld_org_id' as never,
          select: ['fld_name' as never],
        },
      ],
    });
    const r = validateQuery(query, { schemaView: view });
    expect(r.ok).toBe(false);
  });

  it('validates include filter against target', () => {
    const query = q.findMany('tbl_customer', {
      include: [
        {
          reference: 'fld_cust_id' as never,
          filter: f.eq('fld_body', lit.text('x')),
        },
      ],
    });
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });
});

describe('collectRootFieldRefs vs include auth', () => {
  it('root collection excludes include target fields', () => {
    const query = q.findMany('tbl_customer', {
      select: ['fld_name'],
      include: [
        {
          reference: 'fld_org_id' as never,
          select: ['fld_org_name' as never],
          filter: f.eq('fld_org_name', lit.text('A')),
        },
      ],
    });
    expect(collectRootFieldRefs(query).map(String)).toEqual(['fld_name']);
  });

  it('collectIncludeFieldAuth lists target fields per hop', () => {
    const auth = collectIncludeFieldAuth(relSchema(), 'tbl_customer' as never, [
      {
        reference: 'fld_org_id' as never,
        select: ['fld_org_name' as never],
      },
    ]);
    expect(auth).toHaveLength(1);
    expect(auth[0]?.fields.map(String)).toEqual(['fld_org_name']);
    expect(auth[0]?.targetTableId).toBe('tbl_org');
  });

  it('findById select option accepts branded field ids', () => {
    const query = q.findById('tbl_customer', lit.text('c1'), {
      select: ['fld_name'],
    });
    expect(query.select?.map(String)).toEqual(['fld_name']);
  });
});

describe('stripIncludes + digest stability', () => {
  it('stripIncludes removes include without mutating other fields', () => {
    const query = q.findById('tbl_customer', lit.text('c1'), {
      select: ['fld_name'],
      include: [{ reference: 'fld_org_id' as never }],
    });
    const stripped = stripIncludes(query);
    expect(stripped.include).toBeUndefined();
    expect(stripped.select?.map(String)).toEqual(['fld_name']);
  });

  it('digest of query without include is unchanged by unused include helpers', async () => {
    const base = q.findMany('tbl_customer', { limit: 10 });
    const d1 = await queryDigest(base);
    expect(querySchema.safeParse(base).success).toBe(true);
    const d2 = await queryDigest(q.findMany('tbl_customer', { limit: 10 }));
    expect(d1).toBe(d2);
  });

  it('resolveRefs is accepted by querySchema', () => {
    const query = q.resolveRefs('tbl_customer', 'fld_org_id', [lit.text('o1'), lit.text('o2')]);
    expect(querySchema.safeParse(query).success).toBe(true);
  });

  it('resolveRefs rejects oversized key lists', () => {
    const keys = Array.from({ length: 65 }, (_, i) => lit.text(`k${i}`));
    expect(
      querySchema.safeParse({
        op: 'resolveRefs',
        table: 'tbl_customer',
        reference: 'fld_org_id',
        keys,
      }).success,
    ).toBe(false);
  });
});
