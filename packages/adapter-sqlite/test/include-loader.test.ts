import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import {
  BusinessDatabaseManager,
  attachIncludes,
  createLogicalDatabase,
  derivePhysicalSchema,
  executeQuery,
  openControlDb,
  resolveRefsInDatabase,
  schemaIrToSchemaView,
  applyPhysicalSchema,
  type Clock,
} from '../src/index.js';
import { tid } from './query-test-helpers.js';

const ORG = 'tbl_org';
const CUST = 'tbl_customer';
const NOTE = 'tbl_note';
const F_ORG_ID = 'fld_org_id';
const F_ORG_NAME = 'fld_org_name';
const F_CUST_ID = 'fld_cust_id';
const F_CUST_NAME = 'fld_name';
const F_CUST_ORG = 'fld_org_ref';
const F_NOTE_ID = 'fld_note_id';
const F_NOTE_BODY = 'fld_body';
const F_NOTE_CUST = 'fld_cust_ref';

const ir = canonicalizeSchema(
  defineSchema({
    id: 'rel.demo',
    version: '1.0.0',
    tables: {
      orgs: table('orgs', {
        id: ORG,
        primaryKey: [F_ORG_ID],
        fields: {
          id: t.text({ id: F_ORG_ID }),
          name: t.text({ id: F_ORG_NAME }),
        },
      }),
      customers: table('customers', {
        id: CUST,
        primaryKey: [F_CUST_ID],
        fields: {
          id: t.text({ id: F_CUST_ID }),
          name: t.text({ id: F_CUST_NAME }),
          orgId: t
            .text({ id: F_CUST_ORG })
            .nullable()
            .references({ kind: 'same-db', tableId: ORG, onDelete: 'restrict' }),
        },
      }),
      notes: table('notes', {
        id: NOTE,
        primaryKey: [F_NOTE_ID],
        fields: {
          id: t.text({ id: F_NOTE_ID }),
          body: t.text({ id: F_NOTE_BODY }),
          customerId: t
            .text({ id: F_NOTE_CUST })
            .references({ kind: 'same-db', tableId: CUST, onDelete: 'restrict' }),
        },
      }),
    },
  }),
);

describe('include-loader batched lookups', () => {
  const physical = derivePhysicalSchema(ir, 1);
  const schemaView = schemaIrToSchemaView(ir);
  let dir: string;
  let manager: BusinessDatabaseManager;
  let control: ReturnType<typeof openControlDb>['db'];

  afterEach(async () => {
    try {
      await manager?.closeAll();
    } catch {
      /* ignore */
    }
    try {
      control?.close();
    } catch {
      /* already closed / never opened */
    }
    manager = undefined as never;
    control = undefined as never;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined as never;
  });

  async function setup(): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), 'incl-'));
    const databasesDir = join(dir, '.platform', 'databases');
    const opened = openControlDb(join(dir, 'control.sqlite'));
    control = opened.db;
    const t0 = Date.parse('2026-06-01T12:00:00.000Z');
    const clock: Clock = { now: () => new Date(t0) };
    control
      .prepare(
        `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
         VALUES (1, 'ws_i', 'env_local', 1, ?)`,
      )
      .run('2026-06-01T12:00:00.000Z');
    createLogicalDatabase(control, { alias: 'app', databasesDir, clock });
    manager = new BusinessDatabaseManager({
      controlDb: control,
      databasesDir,
      clock,
      limits: { busyTimeoutMs: 500, defaultTransactionTimeoutMs: 10_000 },
    });
    await applyPhysicalSchema(manager, 'app', physical);

    await executeQuery(manager, 'app', physical, {
      op: 'create',
      table: ORG as never,
      data: { [F_ORG_ID]: tid('o1'), [F_ORG_NAME]: tid('Acme') },
    });
    await executeQuery(manager, 'app', physical, {
      op: 'create',
      table: CUST as never,
      data: {
        [F_CUST_ID]: tid('c1'),
        [F_CUST_NAME]: tid('Ada'),
        [F_CUST_ORG]: tid('o1'),
      },
    });
    await executeQuery(manager, 'app', physical, {
      op: 'create',
      table: CUST as never,
      data: {
        [F_CUST_ID]: tid('c2'),
        [F_CUST_NAME]: tid('NullOrg'),
        [F_CUST_ORG]: { type: 'null' },
      },
    });
    await executeQuery(manager, 'app', physical, {
      op: 'create',
      table: NOTE as never,
      data: {
        [F_NOTE_ID]: tid('n1'),
        [F_NOTE_BODY]: tid('hello'),
        [F_NOTE_CUST]: tid('c1'),
      },
    });
    await executeQuery(manager, 'app', physical, {
      op: 'create',
      table: NOTE as never,
      data: {
        [F_NOTE_ID]: tid('n2'),
        [F_NOTE_BODY]: tid('world'),
        [F_NOTE_CUST]: tid('c1'),
      },
    });
  }

  it('attaches belongs-to parent', async () => {
    await setup();
    const root = await executeQuery(manager, 'app', physical, {
      op: 'findById',
      table: CUST as never,
      id: tid('c1'),
    });
    expect(root.kind).toBe('row');
    if (root.kind !== 'row' || !root.row) throw new Error('expected row');
    const nested = await attachIncludes({
      manager,
      databaseAlias: 'app',
      physical,
      schemaView,
      sourceTableId: CUST,
      rows: [root.row],
      includes: [{ reference: F_CUST_ORG as never }],
      context: { allowedFields: 'all' },
      authorizeHop: () => ({ allowedFields: 'all' }),
    });
    expect(nested[0]?._include?.[F_CUST_ORG]).toMatchObject({
      cardinality: 'one',
      row: expect.objectContaining({ [F_ORG_NAME]: 'Acme' }),
    });
  });

  it('null FK yields null without missing', async () => {
    await setup();
    const root = await executeQuery(manager, 'app', physical, {
      op: 'findById',
      table: CUST as never,
      id: tid('c2'),
    });
    if (root.kind !== 'row' || !root.row) throw new Error('expected row');
    const nested = await attachIncludes({
      manager,
      databaseAlias: 'app',
      physical,
      schemaView,
      sourceTableId: CUST,
      rows: [root.row],
      includes: [{ reference: F_CUST_ORG as never }],
      context: { allowedFields: 'all' },
      authorizeHop: () => ({ allowedFields: 'all' }),
    });
    expect(nested[0]?._include?.[F_CUST_ORG]).toEqual({ cardinality: 'one', row: null });
  });

  it('attaches has-many children with per-parent limit', async () => {
    await setup();
    const root = await executeQuery(manager, 'app', physical, {
      op: 'findById',
      table: CUST as never,
      id: tid('c1'),
    });
    if (root.kind !== 'row' || !root.row) throw new Error('expected row');
    const nested = await attachIncludes({
      manager,
      databaseAlias: 'app',
      physical,
      schemaView,
      sourceTableId: CUST,
      rows: [root.row],
      includes: [
        {
          reference: F_NOTE_CUST as never,
          limit: 1,
          orderBy: [{ field: F_NOTE_ID as never, direction: 'asc' }],
        },
      ],
      context: { allowedFields: 'all' },
      authorizeHop: () => ({ allowedFields: 'all' }),
    });
    const many = nested[0]?._include?.[F_NOTE_CUST];
    expect(many?.cardinality).toBe('many');
    if (many?.cardinality !== 'many') throw new Error('expected many');
    expect(many.rows).toHaveLength(1);
    expect(many.rows[0]?.[F_NOTE_ID]).toBe('n1');
  });

  it('resolveRefsInDatabase marks missing keys', async () => {
    await setup();
    const refs = await resolveRefsInDatabase(
      manager,
      'app',
      physical,
      ORG,
      [tid('o1'), tid('missing'), { type: 'null' }],
      { context: { allowedFields: 'all' } },
    );
    expect(refs[0]?.missing).toBe(false);
    expect(refs[0]?.row?.[F_ORG_ID]).toBe('o1');
    expect(refs[1]?.missing).toBe(true);
    expect(refs[1]?.row).toBeNull();
    expect(refs[2]?.missing).toBe(false);
    expect(refs[2]?.row).toBeNull();
  });

  it('authorizeHop denial surfaces as thrown error', async () => {
    await setup();
    const root = await executeQuery(manager, 'app', physical, {
      op: 'findById',
      table: CUST as never,
      id: tid('c1'),
    });
    if (root.kind !== 'row' || !root.row) throw new Error('expected row');
    await expect(
      attachIncludes({
        manager,
        databaseAlias: 'app',
        physical,
        schemaView,
        sourceTableId: CUST,
        rows: [root.row],
        includes: [{ reference: F_CUST_ORG as never }],
        context: { allowedFields: 'all' },
        authorizeHop: () => {
          throw new PlatformError('PERMISSION_DENIED', 'denied');
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('schemaIrToSchemaView carries reference metadata', () => {
    const view = schemaIrToSchemaView(ir);
    const custRef = view.tables[CUST]?.fields[F_CUST_ORG]?.references;
    const noteRef = view.tables[NOTE]?.fields[F_NOTE_CUST]?.references;
    expect(custRef?.kind).toBe('same-db');
    expect(noteRef?.kind).toBe('same-db');
    if (noteRef?.kind === 'same-db') expect(noteRef.tableId).toBe(CUST);
  });
});
