import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizeSchema, check, defineSchema, table, t } from '@meitheal/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { compileSchemaDdl } from '../src/ddl.js';
import { openDatabase } from '../src/driver.js';
import { assertSingleParameterizedStatement, quoteIdentifier } from '../src/sql-guard.js';

function richSchema(enumValues: readonly string[] = ['active', 'inactive']) {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.rich',
      version: '1.0.0',
      tables: {
        orgs: table('orgs', {
          id: 'tbl_org',
          primaryKey: ['fld_org_id'],
          fields: {
            id: t.uuid({ id: 'fld_org_id' }).unique(),
            name: t.text({ id: 'fld_org_name' }),
          },
        }),
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            name: t.text({ id: 'fld_name' }).default("O'Brien"),
            balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
            status: t.enum({ id: 'fld_status', values: enumValues }).default('active'),
            active: t.boolean({ id: 'fld_active' }).default(true),
            orgId: t
              .uuid({ id: 'fld_org' })
              .nullable()
              .references({ kind: 'same-db', tableId: 'tbl_org', onDelete: 'set-null' }),
            ownerId: t.uuid({ id: 'fld_owner' }).references({ kind: 'platform-user' }),
            remoteId: t.uuid({ id: 'fld_remote' }).references({
              kind: 'cross-db',
              schemaId: 'crm.other',
              tableId: 'tbl_remote',
            }),
            meta: t.json({ id: 'fld_meta' }).nullable(),
            createdAt: t.timestamp({ id: 'fld_created' }).default('now'),
          },
          indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
          checks: [
            {
              id: 'chk_balance',
              constraint: check.and(
                check.gte('fld_balance', '0'),
                check.lte('fld_balance', '1000000'),
              ),
            },
          ],
        }),
      },
    }),
  );
}

describe('compileSchemaDdl', () => {
  it('emits deterministic STRICT DDL with PK, FK, checks, indexes, revision column', () => {
    const compiled = compileSchemaDdl(richSchema(), 1);
    expect(compiled.statements).toMatchInlineSnapshot(`
      [
        "CREATE TABLE "tbl_customer_g1" (
        "fld_active" INTEGER CHECK ("fld_active" IN (0, 1)) NOT NULL DEFAULT 1,
        "fld_balance" TEXT CHECK (typeof("fld_balance") = 'text' AND length("fld_balance") <= 21) NOT NULL DEFAULT '0',
        "fld_created" TEXT CHECK (length("fld_created") = 24) NOT NULL,
        "fld_id" TEXT CHECK ("fld_id" GLOB '????????-????-????-????-????????????') NOT NULL UNIQUE,
        "fld_meta" TEXT CHECK (json_valid("fld_meta")),
        "fld_name" TEXT NOT NULL DEFAULT 'O''Brien',
        "fld_org" TEXT CHECK ("fld_org" GLOB '????????-????-????-????-????????????'),
        "fld_owner" TEXT CHECK ("fld_owner" GLOB '????????-????-????-????-????????????') NOT NULL,
        "fld_remote" TEXT CHECK ("fld_remote" GLOB '????????-????-????-????-????????????') NOT NULL,
        "fld_status" TEXT CHECK ("fld_status" IN ('active', 'inactive')) NOT NULL DEFAULT 'active',
        "_platform_rev" INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY ("fld_id"),
        FOREIGN KEY ("fld_org") REFERENCES "tbl_org_g1"("fld_org_id") ON DELETE SET NULL,
        CONSTRAINT "chk_balance" CHECK (("fld_balance" >= '0') AND ("fld_balance" <= '1000000'))
      ) STRICT",
        "CREATE TABLE "tbl_org_g1" (
        "fld_org_id" TEXT CHECK ("fld_org_id" GLOB '????????-????-????-????-????????????') NOT NULL UNIQUE,
        "fld_org_name" TEXT NOT NULL,
        "_platform_rev" INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY ("fld_org_id")
      ) STRICT",
        "CREATE INDEX "idx_name_g1" ON "tbl_customer_g1" ("fld_name")",
      ]
    `);
    // Generated defaults omitted; cross-db / platform-user have no SQL FK.
    expect(compiled.statements.join('\n')).not.toMatch(/DEFAULT.*uuid/i);
    expect(compiled.statements.join('\n')).not.toMatch(/REFERENCES.*"crm/);
    expect(compiled.statements.join('\n')).not.toMatch(/platform-user/);
  });

  it('keeps injection attempts in enum/default/check values inert', () => {
    const evil = ["active'; DROP TABLE orgs;--", "x'; /*", 'y\0z'];
    // NUL rejected at constraint fragment / literal layer for enum via value-codecs
    expect(() => compileSchemaDdl(richSchema([evil[0]!, evil[1]!]), 1)).not.toThrow();
    const ddl = compileSchemaDdl(richSchema([evil[0]!, evil[1]!]), 1).statements.join('\n');
    expect(ddl).toContain("'active''; DROP TABLE orgs;--'");
    // Payload ';' lives inside quoted literals; gateway still sees one statement each.
    const statements = compileSchemaDdl(richSchema([evil[0]!, evil[1]!]), 1).statements;
    expect(statements).toHaveLength(3);
    for (const stmt of statements) {
      expect(() => assertSingleParameterizedStatement(stmt)).not.toThrow();
      expect(stmt.endsWith('STRICT') || stmt.startsWith('CREATE INDEX')).toBe(true);
    }
    expect(() => compileSchemaDdl(richSchema([evil[2]!, 'ok']), 1)).toThrow(/invalid enum value/i);

    expect(() =>
      compileSchemaDdl(
        canonicalizeSchema(
          defineSchema({
            id: 'app.evil',
            version: '1.0.0',
            tables: {
              t: table('t', {
                id: 'tbl_t',
                primaryKey: ['fld_id'],
                fields: {
                  id: t.text({ id: 'fld_id' }),
                  note: t.text({ id: 'fld_note' }).default("'; DROP TABLE t;--"),
                },
                checks: [
                  {
                    id: 'chk_note',
                    constraint: check.eq('fld_note', "'; DELETE FROM t;--"),
                  },
                ],
              }),
            },
          }),
        ),
        1,
      ),
    ).not.toThrow();
  });

  it('executes DDL against node:sqlite with FK/unique/check/STRICT enforcement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ddl-'));
    const db = openDatabase(join(dir, 'biz.sqlite'));
    try {
      const compiled = compileSchemaDdl(richSchema(), 1);
      // Create org first so FK target exists for clarity (SQLite allows either order).
      for (const stmt of [...compiled.statements].sort((a, b) => {
        const aOrg = a.includes('tbl_org_g1') && a.startsWith('CREATE TABLE') ? 0 : 1;
        const bOrg = b.includes('tbl_org_g1') && b.startsWith('CREATE TABLE') ? 0 : 1;
        return aOrg - bOrg;
      })) {
        db.exec(stmt);
      }

      const orgId = '00000000-0000-4000-8000-000000000001';
      const custId = '00000000-0000-4000-8000-000000000002';
      db.prepare(
        `INSERT INTO ${quoteIdentifier('tbl_org_g1')} ("fld_org_id", "fld_org_name") VALUES (?, ?)`,
      ).run(orgId, 'Acme');

      db.prepare(
        `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
          ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        custId,
        'Ada',
        '10.0000',
        'active',
        1,
        orgId,
        '00000000-0000-4000-8000-000000000099',
        '00000000-0000-4000-8000-000000000098',
        '2026-01-01T00:00:00.000Z',
      );

      expect(() =>
        db
          .prepare(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            custId,
            'Dup',
            '1.0000',
            'active',
            1,
            orgId,
            '00000000-0000-4000-8000-000000000099',
            '00000000-0000-4000-8000-000000000098',
            '2026-01-01T00:00:00.000Z',
          ),
      ).toThrow(); // unique / PK

      expect(() =>
        db
          .prepare(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            '00000000-0000-4000-8000-000000000003',
            'Neg',
            '-1.0000',
            'active',
            1,
            orgId,
            '00000000-0000-4000-8000-000000000099',
            '00000000-0000-4000-8000-000000000098',
            '2026-01-01T00:00:00.000Z',
          ),
      ).toThrow(); // check

      expect(() =>
        db
          .prepare(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            '00000000-0000-4000-8000-000000000004',
            'BadFk',
            '1.0000',
            'active',
            1,
            '00000000-0000-4000-8000-000000000777',
            '00000000-0000-4000-8000-000000000099',
            '00000000-0000-4000-8000-000000000098',
            '2026-01-01T00:00:00.000Z',
          ),
      ).toThrow(); // FK

      expect(() =>
        db
          .prepare(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            '00000000-0000-4000-8000-000000000005',
            'BadEnum',
            '1.0000',
            'nope',
            1,
            orgId,
            '00000000-0000-4000-8000-000000000099',
            '00000000-0000-4000-8000-000000000098',
            '2026-01-01T00:00:00.000Z',
          ),
      ).toThrow(); // enum CHECK

      // STRICT: wrong type for INTEGER column
      expect(() =>
        db
          .prepare(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              ("fld_id", "fld_name", "fld_balance", "fld_status", "fld_active", "fld_org", "fld_owner", "fld_remote", "fld_created")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            '00000000-0000-4000-8000-000000000006',
            'Strict',
            '1.0000',
            'active',
            'yes',
            orgId,
            '00000000-0000-4000-8000-000000000099',
            '00000000-0000-4000-8000-000000000098',
            '2026-01-01T00:00:00.000Z',
          ),
      ).toThrow();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

afterEach(() => {
  /* reserved for future shared cleanup */
});
