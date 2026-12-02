import { describe, expect, it } from 'vitest';
import {
  MAX_TEXT_LITERAL_LENGTH,
  STABLE_ID_PATTERN,
  f,
  fieldIdSchema,
  lit,
  q,
  querySchema,
  tableIdSchema,
  validateQuery,
  wireLiteralSchema,
} from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();

describe('injection resistance by construction', () => {
  it('rejects identifiers that look like SQL', () => {
    for (const bad of [
      'users; DROP TABLE users--',
      '1=1',
      'fld name',
      '',
      'fld$name',
      '../../etc',
      'fld\x00id',
    ]) {
      expect(STABLE_ID_PATTERN.test(bad), bad).toBe(false);
      expect(fieldIdSchema.safeParse(bad).success, bad).toBe(false);
      expect(tableIdSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('accepts opaque stable ids that are not physical names', () => {
    for (const id of ['tbl_customers', 'fld_note_id', 'ref_orders.v1', 'A']) {
      expect(STABLE_ID_PATTERN.test(id)).toBe(true);
    }
  });

  it('carries hostile text literals as data only', () => {
    const hostile = [
      `'; DROP TABLE users; --`,
      `' OR '1'='1`,
      '"; DELETE FROM t; --',
      '\x00\x01\x02NUL bytes',
      '🚀'.repeat(100),
      'a\u0301'.repeat(50), // combining accents
      '\\u0000',
      '%_LIKE_meta',
    ];
    for (const value of hostile) {
      const litVal = lit.text(value);
      expect(wireLiteralSchema.safeParse(litVal).success, value).toBe(true);
      const query = q.findMany('tbl_customers', {
        filter: f.eq('fld_name', litVal),
      });
      const parsed = querySchema.safeParse(query);
      expect(parsed.success).toBe(true);
      if (parsed.success && parsed.data.op === 'findMany' && parsed.data.filter?.op === 'eq') {
        // Value is preserved verbatim — never interpreted as code.
        expect(parsed.data.filter.value).toEqual({ type: 'text', value });
      }
      const validated = validateQuery(query, { schemaView: view });
      expect(validated.ok).toBe(true);
    }
  });

  it('rejects oversized hostile strings', () => {
    const huge = 'DROP TABLE '.repeat(MAX_TEXT_LITERAL_LENGTH);
    expect(wireLiteralSchema.safeParse({ type: 'text', value: huge }).success).toBe(false);
  });

  it('rejects raw SQL operation shapes', () => {
    for (const bad of [
      { op: 'sql', query: 'SELECT * FROM users' },
      { op: 'execute', statement: 'DELETE FROM t' },
      { table: 'tbl_customers', where: "1=1 OR 'a'='a'" },
    ]) {
      expect(querySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('create data values remain tagged literals, not expressions', () => {
    const query = q.create('tbl_customers', {
      fld_name: lit.text(`Robert'); DROP TABLE students;--`),
    });
    const parsed = querySchema.parse(query);
    if (parsed.op !== 'create') throw new Error('expected create');
    expect(parsed.data['fld_name']).toEqual({
      type: 'text',
      value: `Robert'); DROP TABLE students;--`,
    });
    // No string field is an executable expression — only {type,value} tags.
    for (const v of Object.values(parsed.data)) {
      expect(v).toHaveProperty('type');
      expect(typeof v.type).toBe('string');
    }
  });

  it('unicode edge-case ids are rejected unless they match grammar', () => {
    expect(fieldIdSchema.safeParse('fld_名前').success).toBe(false);
    expect(fieldIdSchema.safeParse('fld_\u200Bhidden').success).toBe(false);
  });
});
