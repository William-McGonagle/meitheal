/**
 * Portable data conformance case DEFINITIONS (06.07).
 * Cases are pure functions over {@link DataAdapterUnderTest} — no adapter/SQLite imports.
 * Query ASTs are plain objects (stable ids) so this package stays free of `@meitheal/query`.
 */

import { expect } from 'vitest';
import {
  isPlatformError,
  type ConformanceQuery,
  type ConformanceResult,
  type DataAdapterUnderTest,
  type DataConformanceCase,
} from './types.js';

function expectErrorCode(error: unknown, code: string): void {
  expect(isPlatformError(error)).toBe(true);
  expect((error as { code: string }).code).toBe(code);
}

async function expectThrows(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
    expect.fail(`expected PlatformError ${code}`);
  } catch (error) {
    expectErrorCode(error, code);
  }
}

function asWrite(result: ConformanceResult): Extract<ConformanceResult, { kind: 'write' }> {
  expect(result.kind).toBe('write');
  return result as Extract<ConformanceResult, { kind: 'write' }>;
}

function asRows(result: ConformanceResult): Extract<ConformanceResult, { kind: 'rows' }> {
  expect(result.kind).toBe('rows');
  return result as Extract<ConformanceResult, { kind: 'rows' }>;
}

function asRow(result: ConformanceResult): Extract<ConformanceResult, { kind: 'row' }> {
  expect(result.kind).toBe('row');
  return result as Extract<ConformanceResult, { kind: 'row' }>;
}

function caseOf(
  id: string,
  group: string,
  description: string,
  run: (adapter: DataAdapterUnderTest) => Promise<void>,
): DataConformanceCase {
  return { id, group, description, run };
}

const t = (value: string) => ({ type: 'text' as const, value });
const d = (value: string) => ({ type: 'decimal' as const, value });
const b = (value: boolean) => ({ type: 'boolean' as const, value });
const big = (value: string) => ({ type: 'bigint' as const, value });
const j = (value: unknown) => ({ type: 'json' as const, value });
const n = () => ({ type: 'null' as const });

async function seedOrgCustomerNote(adapter: DataAdapterUnderTest): Promise<void> {
  const { ids, databases, schemas, actors } = adapter;
  const db = databases.primary;
  const schemaId = schemas.primary;
  const owner = actors.owner;
  const exec = (query: ConformanceQuery) =>
    adapter.execute({ database: db, schemaId, query, actor: owner });

  await exec({
    op: 'create',
    table: ids.org,
    data: { [ids.orgId]: t('org_1'), [ids.orgName]: t('Acme') },
  });
  await exec({
    op: 'create',
    table: ids.customer,
    data: {
      [ids.customerId]: t('cust_1'),
      [ids.customerName]: t('Ada'),
      [ids.customerOrgId]: t('org_1'),
      [ids.customerAmount]: d('10.5'),
      [ids.customerActive]: b(true),
      [ids.customerMeta]: j({ a: 1 }),
      [ids.customerBig]: big('9007199254740993'),
    },
  });
  await exec({
    op: 'create',
    table: ids.customer,
    data: {
      [ids.customerId]: t('cust_2'),
      [ids.customerName]: t('Grace'),
      [ids.customerOrgId]: t('org_1'),
      [ids.customerAmount]: d('0.1'),
      [ids.customerActive]: b(false),
      [ids.customerMeta]: n(),
      [ids.customerBig]: big('1'),
    },
  });
  await exec({
    op: 'create',
    table: ids.customer,
    data: {
      [ids.customerId]: t('cust_null_org'),
      [ids.customerName]: t('Orphan'),
      [ids.customerOrgId]: n(),
      [ids.customerAmount]: d('0'),
      [ids.customerActive]: b(true),
      [ids.customerMeta]: j({}),
      [ids.customerBig]: big('0'),
    },
  });
  await exec({
    op: 'create',
    table: ids.note,
    data: {
      [ids.noteId]: t('note_1'),
      [ids.noteBody]: t('hello'),
      [ids.noteCustomerId]: t('cust_1'),
    },
  });
  await exec({
    op: 'create',
    table: ids.note,
    data: {
      [ids.noteId]: t('note_2'),
      [ids.noteBody]: t('world'),
      [ids.noteCustomerId]: t('cust_1'),
    },
  });
}

/** All portable case definitions. */
export function dataConformanceCases(): DataConformanceCase[] {
  return [
    caseOf(
      'enc-null-roundtrip',
      'encoding',
      'null literal round-trips on nullable fields',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const row = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: { op: 'findById', table: a.ids.customer, id: t('cust_2') },
          }),
        );
        expect(row.row?.[a.ids.customerMeta]).toBeNull();
        expect(row.row?.[a.ids.customerAmount]).toBe('0.1');
      },
    ),

    caseOf('enc-decimal-exact', 'encoding', 'decimal is exact TEXT, not float', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const row = asRow(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: { op: 'findById', table: a.ids.customer, id: t('cust_1') },
        }),
      );
      expect(row.row?.[a.ids.customerAmount]).toBe('10.5');
      expect(row.row?.[a.ids.customerAmount]).not.toBe(10.5);
    }),

    caseOf(
      'enc-decimal-null',
      'encoding',
      'a nullable decimal accepts null on create and reads back null',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const exec = (query: ConformanceQuery) =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query,
          });
        await exec({
          op: 'create',
          table: a.ids.customer,
          data: {
            [a.ids.customerId]: t('cust_null_amount'),
            [a.ids.customerName]: t('NoAmount'),
            [a.ids.customerAmount]: n(),
            [a.ids.customerActive]: b(true),
            [a.ids.customerMeta]: j({}),
            [a.ids.customerBig]: big('0'),
          },
        });
        const row = asRow(
          await exec({ op: 'findById', table: a.ids.customer, id: t('cust_null_amount') }),
        );
        expect(row.row?.[a.ids.customerAmount]).toBeNull();
      },
    ),

    caseOf(
      'enc-bigint-beyond-safe',
      'encoding',
      'bigint beyond Number.MAX_SAFE_INTEGER',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const row = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: { op: 'findById', table: a.ids.customer, id: t('cust_1') },
          }),
        );
        expect(row.row?.[a.ids.customerBig]).toBe('9007199254740993');
      },
    ),

    caseOf('enc-json-roundtrip', 'encoding', 'json value round-trips', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const row = asRow(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findById',
            table: a.ids.customer,
            id: t('cust_1'),
            select: [a.ids.customerId, a.ids.customerMeta],
          },
        }),
      );
      expect(row.row?.[a.ids.customerMeta]).toEqual({ a: 1 });
    }),

    caseOf('filter-eq', 'filters', 'eq filter returns matching rows', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const rows = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            filter: { op: 'eq', field: a.ids.customerActive, value: b(true) },
            orderBy: [{ field: a.ids.customerId, direction: 'asc' }],
          },
        }),
      );
      expect(rows.rows.map((r) => r[a.ids.customerId])).toEqual(['cust_1', 'cust_null_org']);
    }),

    caseOf('filter-null-isNull', 'filters', 'isNull matches SQL NULL (not eq null)', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const rows = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            filter: { op: 'isNull', field: a.ids.customerOrgId },
          },
        }),
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.[a.ids.customerId]).toBe('cust_null_org');
    }),

    caseOf('filter-eq-null-rejected', 'filters', 'eq with null literal is invalid', async (a) => {
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'findMany',
              table: a.ids.customer,
              filter: { op: 'eq', field: a.ids.customerAmount, value: n() },
            },
          }),
        'VALIDATION_FAILED',
      );
    }),

    caseOf('order-nulls-asc', 'ordering', 'ASC orders nulls first (normalized)', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const rows = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            orderBy: [{ field: a.ids.customerOrgId, direction: 'asc' }],
            select: [a.ids.customerId, a.ids.customerOrgId],
          },
        }),
      );
      expect(rows.rows[0]?.[a.ids.customerOrgId]).toBeNull();
    }),

    caseOf('cursor-page', 'pagination', 'cursor pagination is stable and bounded', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const page1 = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            orderBy: [{ field: a.ids.customerId, direction: 'asc' }],
            limit: 2,
          },
        }),
      );
      expect(page1.rows).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      const page2 = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            orderBy: [{ field: a.ids.customerId, direction: 'asc' }],
            limit: 2,
            cursor: page1.nextCursor,
          },
        }),
      );
      expect(page2.rows.length).toBeGreaterThanOrEqual(1);
      const ids = [...page1.rows, ...page2.rows].map((r) => r[a.ids.customerId]);
      expect(new Set(ids).size).toBe(ids.length);
    }),

    caseOf('cursor-tamper', 'pagination', 'tampered cursor is rejected', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'findMany',
              table: a.ids.customer,
              orderBy: [{ field: a.ids.customerId, direction: 'asc' }],
              limit: 1,
              cursor: 'not-a-valid-cursor',
            },
          }),
        'VALIDATION_FAILED',
      );
    }),

    caseOf(
      'idempotency-replay',
      'writes',
      'idempotent create replays the same result',
      async (a) => {
        await a.reset?.();
        const create: ConformanceQuery = {
          op: 'create',
          table: a.ids.org,
          data: { [a.ids.orgId]: t('org_idem'), [a.ids.orgName]: t('Idem') },
          idempotencyKey: 'idem-1',
        };
        const first = asWrite(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: create,
          }),
        );
        const second = asWrite(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: create,
          }),
        );
        expect(second.row?.[a.ids.orgId]).toBe(first.row?.[a.ids.orgId]);
      },
    ),

    caseOf(
      'idempotency-conflict',
      'writes',
      'idempotency key reuse with different body conflicts',
      async (a) => {
        await a.reset?.();
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'create',
            table: a.ids.org,
            data: { [a.ids.orgId]: t('org_c1'), [a.ids.orgName]: t('A') },
            idempotencyKey: 'idem-conflict',
          },
        });
        await expectThrows(
          () =>
            a.execute({
              database: a.databases.primary,
              schemaId: a.schemas.primary,
              actor: a.actors.owner,
              query: {
                op: 'create',
                table: a.ids.org,
                data: { [a.ids.orgId]: t('org_c2'), [a.ids.orgName]: t('B') },
                idempotencyKey: 'idem-conflict',
              },
            }),
          'CONFLICT',
        );
      },
    ),

    caseOf(
      'expected-revision',
      'writes',
      'conditional update requires matching revision',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const found = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: { op: 'findById', table: a.ids.customer, id: t('cust_1') },
          }),
        );
        const rev = String(found.row?._platform_rev ?? '1');
        await expectThrows(
          () =>
            a.execute({
              database: a.databases.primary,
              schemaId: a.schemas.primary,
              actor: a.actors.owner,
              query: {
                op: 'update',
                table: a.ids.customer,
                id: t('cust_1'),
                data: { [a.ids.customerName]: t('X') },
                expectedRevision: '99999',
              },
            }),
          'CONFLICT',
        );
        const ok = asWrite(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'update',
              table: a.ids.customer,
              id: t('cust_1'),
              data: { [a.ids.customerName]: t('Ada2') },
              expectedRevision: rev,
            },
          }),
        );
        expect(ok.row?.[a.ids.customerName]).toBe('Ada2');
      },
    ),

    caseOf('batch-atomic', 'writes', 'batch is atomic on mid-batch failure', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'batch',
              items: [
                {
                  op: 'create',
                  table: a.ids.org,
                  data: { [a.ids.orgId]: t('org_batch'), [a.ids.orgName]: t('Batch') },
                },
                {
                  op: 'create',
                  table: a.ids.org,
                  data: { [a.ids.orgId]: t('org_1'), [a.ids.orgName]: t('Dup') },
                },
              ],
            },
          }),
        'CONFLICT',
      );
      const missing = asRow(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: { op: 'findById', table: a.ids.org, id: t('org_batch') },
        }),
      );
      expect(missing.row).toBeNull();
    }),

    caseOf(
      'rel-belongs-to',
      'relationships',
      'same-db belongs-to include nests the parent',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const row = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'findById',
              table: a.ids.customer,
              id: t('cust_1'),
              include: [
                {
                  reference: a.ids.customerOrgId,
                  select: [a.ids.orgId, a.ids.orgName],
                },
              ],
            },
          }),
        );
        const inc = row.row?._include as
          Record<string, { cardinality: string; row: Record<string, unknown> | null }> | undefined;
        expect(inc?.[a.ids.customerOrgId]?.cardinality).toBe('one');
        expect(inc?.[a.ids.customerOrgId]?.row?.[a.ids.orgName]).toBe('Acme');
      },
    ),

    caseOf(
      'rel-has-many',
      'relationships',
      'same-db has-many include nests children',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const row = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'findById',
              table: a.ids.customer,
              id: t('cust_1'),
              include: [
                {
                  reference: a.ids.noteCustomerId,
                  orderBy: [{ field: a.ids.noteId, direction: 'asc' }],
                },
              ],
            },
          }),
        );
        const inc = row.row?._include as
          Record<string, { cardinality: string; rows: Record<string, unknown>[] }> | undefined;
        expect(inc?.[a.ids.noteCustomerId]?.cardinality).toBe('many');
        expect(inc?.[a.ids.noteCustomerId]?.rows).toHaveLength(2);
      },
    ),

    caseOf(
      'rel-null-fk',
      'relationships',
      'null belongs-to FK nests null without missing flag',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const row = asRow(
          await a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'findById',
              table: a.ids.customer,
              id: t('cust_null_org'),
              include: [{ reference: a.ids.customerOrgId }],
            },
          }),
        );
        const inc = row.row?._include as
          Record<string, { cardinality: string; row: null; missing?: true }> | undefined;
        expect(inc?.[a.ids.customerOrgId]?.row).toBeNull();
        expect(inc?.[a.ids.customerOrgId]?.missing).toBeUndefined();
      },
    ),

    caseOf(
      'rel-denied-hop',
      'relationships',
      'denied include hop is explicit PERMISSION_DENIED',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        await expectThrows(
          () =>
            a.execute({
              database: a.databases.primary,
              schemaId: a.schemas.primary,
              actor: a.actors.denied,
              query: {
                op: 'findById',
                table: a.ids.customer,
                id: t('cust_1'),
                include: [{ reference: a.ids.customerOrgId }],
              },
            }),
          'PERMISSION_DENIED',
        );
      },
    ),

    caseOf(
      'rel-resolve-refs',
      'relationships',
      'resolveRefs returns missing for unknown keys',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        const result = await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'resolveRefs',
            table: a.ids.customer,
            reference: a.ids.customerOrgId,
            keys: [t('org_1'), t('nope')],
          },
        });
        expect(result.kind).toBe('refs');
        if (result.kind !== 'refs') return;
        expect(result.refs).toHaveLength(2);
        expect(result.refs[0]?.missing).toBe(false);
        expect(result.refs[0]?.row?.[a.ids.orgId]).toBe('org_1');
        expect(result.refs[1]?.missing).toBe(true);
        expect(result.refs[1]?.row).toBeNull();
      },
    ),

    caseOf(
      'auth-denied-field-filter',
      'auth',
      'filter on denied field is PERMISSION_DENIED',
      async (a) => {
        await a.reset?.();
        await seedOrgCustomerNote(a);
        await expectThrows(
          () =>
            a.execute({
              database: a.databases.primary,
              schemaId: a.schemas.primary,
              actor: a.actors.fieldLimited,
              query: {
                op: 'findMany',
                table: a.ids.customer,
                filter: { op: 'eq', field: a.ids.customerAmount, value: d('10.5') },
              },
            }),
          'PERMISSION_DENIED',
        );
      },
    ),

    caseOf('auth-table-deny', 'auth', 'table deny does not leak existence', async (a) => {
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.denied,
            query: { op: 'findMany', table: a.ids.customer, limit: 1 },
          }),
        'PERMISSION_DENIED',
      );
    }),

    caseOf('inj-identifier', 'injection', 'SQL in table id is rejected', async (a) => {
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: { op: 'findMany', table: 'tbl_x; DROP TABLE t', limit: 1 },
          }),
        'VALIDATION_FAILED',
      );
    }),

    caseOf('inj-like', 'injection', 'LIKE metacharacters in contains are inert', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      const rows = asRows(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findMany',
            table: a.ids.customer,
            filter: { op: 'contains', field: a.ids.customerName, value: t('%') },
          },
        }),
      );
      expect(rows.rows).toHaveLength(0);
    }),

    caseOf('inj-json', 'injection', 'hostile JSON string does not escape encoding', async (a) => {
      await a.reset?.();
      await a.execute({
        database: a.databases.primary,
        schemaId: a.schemas.primary,
        actor: a.actors.owner,
        query: {
          op: 'create',
          table: a.ids.org,
          data: { [a.ids.orgId]: t('org_json'), [a.ids.orgName]: t('JsonOrg') },
        },
      });
      await a.execute({
        database: a.databases.primary,
        schemaId: a.schemas.primary,
        actor: a.actors.owner,
        query: {
          op: 'create',
          table: a.ids.customer,
          data: {
            [a.ids.customerId]: t('cust_json'),
            [a.ids.customerName]: t('J'),
            [a.ids.customerOrgId]: t('org_json'),
            [a.ids.customerAmount]: d('1'),
            [a.ids.customerActive]: b(true),
            [a.ids.customerMeta]: j({ x: "'; DROP TABLE customers;--" }),
            [a.ids.customerBig]: big('0'),
          },
        },
      });
      const row = asRow(
        await a.execute({
          database: a.databases.primary,
          schemaId: a.schemas.primary,
          actor: a.actors.owner,
          query: {
            op: 'findById',
            table: a.ids.customer,
            id: t('cust_json'),
            select: [a.ids.customerMeta],
          },
        }),
      );
      expect(row.row?.[a.ids.customerMeta]).toEqual({ x: "'; DROP TABLE customers;--" });
    }),

    caseOf('tx-unique-conflict', 'transaction', 'unique violation maps to CONFLICT', async (a) => {
      await a.reset?.();
      await seedOrgCustomerNote(a);
      await expectThrows(
        () =>
          a.execute({
            database: a.databases.primary,
            schemaId: a.schemas.primary,
            actor: a.actors.owner,
            query: {
              op: 'create',
              table: a.ids.org,
              data: { [a.ids.orgId]: t('org_1'), [a.ids.orgName]: t('Dup') },
            },
          }),
        'CONFLICT',
      );
    }),
  ];
}
