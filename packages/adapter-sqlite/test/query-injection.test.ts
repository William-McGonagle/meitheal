import { describe, expect, it } from 'vitest';
import { MAX_IN_LIST_SIZE, MAX_TEXT_LITERAL_LENGTH } from '@meitheal/query';
import { compileQuery, quoteIdentifier, REVISION_COLUMN } from '../src/index.js';
import {
  F_ACTIVE,
  F_ID,
  F_NAME,
  F_OWNER,
  TABLE,
  q,
  samplePhysical,
  tid,
} from './query-test-helpers.js';

const physical = samplePhysical();
const physicalTable = physical.tables[TABLE]!.table;
const quotedTable = quoteIdentifier(physicalTable);
const quotedFields = new Set(
  [...physical.tables[TABLE]!.fieldOrder, REVISION_COLUMN].map((c) => quoteIdentifier(c)),
);

/** Assert SQL contains only `?` placeholders for values and quoted physical identifiers. */
function assertSafeSql(sql: string, params: readonly unknown[]): void {
  expect(sql).toContain(quotedTable);
  expect(sql.includes("'")).toBe(false);
  for (const m of sql.matchAll(/"([^"]+)"/g)) {
    const ident = `"${m[1]}"`;
    expect(quotedFields.has(ident) || ident === quotedTable).toBe(true);
  }
  expect(Array.isArray(params)).toBe(true);
}

describe('query injection suite', () => {
  it('never interpolates SQL metacharacters, quotes, or NULs into SQL text', async () => {
    const hostile = ["'; DROP TABLE x;--", "1' OR '1'='1", 'a\0b', `${'x'.repeat(10_000)}`];
    for (const value of hostile) {
      const clipped = value.slice(0, MAX_TEXT_LITERAL_LENGTH);
      if (clipped.includes('\0')) {
        await expect(
          compileQuery(
            q({
              op: 'findMany',
              table: TABLE,
              filter: { op: 'eq', field: F_NAME, value: { type: 'text', value: clipped } },
            }),
            physical,
          ),
        ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        continue;
      }
      const compiled = await compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'eq', field: F_NAME, value: { type: 'text', value: clipped } },
        }),
        physical,
      );
      assertSafeSql(compiled.sql, compiled.params);
      expect(compiled.sql).not.toContain(clipped.slice(0, 20));
      expect(compiled.params[0]).toBe(clipped);
    }
  });

  it('rejects identifiers that are not in the physical schema', async () => {
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: {
            op: 'eq',
            field: 'fld_id;drop',
            value: tid('x'),
          },
        }),
        physical,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: 'tbl_item;drop',
          select: [F_ID],
        }),
        physical,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('rejects tampered cursors without embedding payload into SQL', async () => {
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          cursor: Buffer.from('{"body":{"v":1},"digest":"sha256:dead"}').toString('base64url'),
        }),
        physical,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('rejects oversized IN lists at the AST boundary; in-bound lists stay parameterized', async () => {
    const values = Array.from({ length: MAX_IN_LIST_SIZE }, (_, i) => tid(`v${i}`));
    const compiled = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        filter: { op: 'in', field: F_OWNER, values },
      }),
      physical,
    );
    assertSafeSql(compiled.sql, compiled.params);
    const placeholders = (compiled.sql.match(/\?/g) ?? []).length;
    expect(placeholders).toBeGreaterThanOrEqual(MAX_IN_LIST_SIZE);

    const tooMany = [...values, tid('extra')];
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'in', field: F_OWNER, values: tooMany },
        }),
        physical,
      ),
    ).rejects.toBeTruthy();
  });

  it('keeps create/update payloads out of SQL text', async () => {
    const name = `Robert'); DROP TABLE ${physicalTable};--`;
    const compiled = await compileQuery(
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid('x1'),
          [F_NAME]: { type: 'text', value: name },
          [F_OWNER]: tid('o'),
          [F_ACTIVE]: { type: 'boolean', value: true },
        },
      }),
      physical,
    );
    assertSafeSql(compiled.sql, compiled.params);
    expect(compiled.sql).not.toContain('DROP');
    expect(compiled.params).toContain(name);
  });
});
