import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  addDecimals,
  columnConstraintFragments,
  decodeValue,
  decimalSortKey,
  encodeDecimal,
  encodeValue,
  sqliteColumnType,
  type ValueType,
} from '../src/index.js';

function roundtrip(type: ValueType, value: unknown): unknown {
  return decodeValue(type, encodeValue(type, value));
}

describe('value codecs — uuid', () => {
  const t: ValueType = { type: 'uuid' };
  it('roundtrips lowercase uuid', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(roundtrip(t, id)).toBe(id);
    expect(encodeValue(t, id.toUpperCase())).toBe(id);
  });
  it('rejects invalid uuid', () => {
    expect(() => encodeValue(t, 'not-a-uuid')).toThrow(PlatformError);
    expect(() => encodeValue(t, '550e8400-e29b-41d4-a716-44665544000g')).toThrow(PlatformError);
  });
  it('maps to TEXT', () => {
    expect(sqliteColumnType(t)).toBe('TEXT');
  });
});

describe('value codecs — text', () => {
  it('roundtrips and enforces maxLength / NUL', () => {
    expect(roundtrip({ type: 'text' }, 'hello')).toBe('hello');
    expect(() => encodeValue({ type: 'text', maxLength: 3 }, 'abcd')).toThrow(PlatformError);
    expect(() => encodeValue({ type: 'text' }, 'a\0b')).toThrow(PlatformError);
  });
});

describe('value codecs — integer', () => {
  it('roundtrips safe integers and rejects unsafe / non-integers', () => {
    expect(roundtrip({ type: 'integer' }, 42)).toBe(42);
    expect(roundtrip({ type: 'integer' }, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => encodeValue({ type: 'integer' }, Number.MAX_SAFE_INTEGER + 1)).toThrow(
      PlatformError,
    );
    expect(() => encodeValue({ type: 'integer' }, 1.5)).toThrow(PlatformError);
    expect(() => encodeValue({ type: 'integer' }, '1')).toThrow(PlatformError);
  });
});

describe('value codecs — bigint / int64', () => {
  const t: ValueType = { type: 'bigint' };
  it('roundtrips beyond 2^53 and rejects outside int64', () => {
    const beyond = 2n ** 60n;
    expect(encodeValue(t, beyond)).toBe(beyond);
    expect(decodeValue(t, beyond)).toBe(beyond.toString());
    expect(encodeValue(t, beyond.toString())).toBe(beyond);
    expect(encodeValue(t, -(2n ** 63n))).toBe(-(2n ** 63n));
    expect(encodeValue(t, 2n ** 63n - 1n)).toBe(2n ** 63n - 1n);
    expect(() => encodeValue(t, 2n ** 63n)).toThrow(PlatformError);
    expect(() => encodeValue(t, -(2n ** 63n) - 1n)).toThrow(PlatformError);
  });
  it('maps to INTEGER', () => {
    expect(sqliteColumnType(t)).toBe('INTEGER');
  });
});

describe('value codecs — decimal (exact money)', () => {
  const money: ValueType = { type: 'decimal', precision: 10, scale: 2 };

  it('stores canonical TEXT never float; rejects excess fraction digits', () => {
    expect(encodeValue(money, '0.10')).toBe('0.1');
    expect(encodeValue(money, '0.20')).toBe('0.2');
    expect(encodeValue(money, '12.00')).toBe('12');
    expect(() => encodeValue(money, '1.234')).toThrow(PlatformError);
    expect(() => encodeValue(money, 0.1)).toThrow(/never a float/);
    expect(sqliteColumnType(money)).toBe('TEXT');
  });

  it('0.10 + 0.20 equals 0.30 exactly via scaled integer arithmetic', () => {
    const a = encodeDecimal('0.10', 10, 2);
    const b = encodeDecimal('0.20', 10, 2);
    const sum = addDecimals(a, b, 10, 2);
    expect(sum).toBe(encodeDecimal('0.30', 10, 2));
    expect(sum).toBe('0.3');
    // Demonstrate float would be wrong:
    expect(0.1 + 0.2 === 0.3).toBe(false);
  });

  it('sort keys order numerically including negatives', () => {
    const vals = ['-10.5', '-2', '-0.01', '0', '0.01', '2', '10.5', '9'];
    const p = 6;
    const s = 2;
    const sorted = [...vals].sort((x, y) =>
      decimalSortKey(encodeDecimal(x, p, s), p, s).localeCompare(
        decimalSortKey(encodeDecimal(y, p, s), p, s),
      ),
    );
    expect(sorted).toEqual(['-10.5', '-2', '-0.01', '0', '0.01', '2', '9', '10.5']);
    // Canonical text lexicographic order is wrong:
    const lex = [...vals].map((v) => encodeDecimal(v, p, s)).sort();
    expect(lex).not.toEqual(sorted.map((v) => encodeDecimal(v, p, s)));
  });

  it('rejects precision overflow', () => {
    expect(() => encodeDecimal('1000.00', 5, 2)).toThrow(PlatformError);
  });
});

describe('value codecs — enum / json / boolean / nullable', () => {
  it('enum validates membership', () => {
    const t: ValueType = { type: 'enum', values: ['open', 'closed'] };
    expect(roundtrip(t, 'open')).toBe('open');
    expect(() => encodeValue(t, 'other')).toThrow(PlatformError);
    expect(columnConstraintFragments(t).some((f) => f.includes("'open'"))).toBe(true);
  });

  it('json stores canonical TEXT', () => {
    const t: ValueType = { type: 'json' };
    expect(encodeValue(t, { b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(decodeValue(t, '{"a":2,"b":1}')).toEqual({ a: 2, b: 1 });
    expect(() => encodeValue(t, undefined)).toThrow(PlatformError);
  });

  it('boolean is 0/1', () => {
    expect(encodeValue({ type: 'boolean' }, true)).toBe(1);
    expect(encodeValue({ type: 'boolean' }, false)).toBe(0);
    expect(decodeValue({ type: 'boolean' }, 1)).toBe(true);
    expect(decodeValue({ type: 'boolean' }, 0)).toBe(false);
  });

  it('nullable allows null and rejects undefined', () => {
    expect(encodeValue({ type: 'text', nullable: true }, null)).toBeNull();
    expect(decodeValue({ type: 'text', nullable: true }, null)).toBeNull();
    expect(() => encodeValue({ type: 'text' }, null)).toThrow(PlatformError);
    expect(() => encodeValue({ type: 'text', nullable: true }, undefined)).toThrow(PlatformError);
  });
});

describe('value codecs — nullable decimal column constraint (regression)', () => {
  // `typeof(NULL)` is 'null': a CHECK that evaluates to false rejects the row, so a nullable decimal
  // column must let NULL through while still rejecting non-text storage and over-long text.
  function table(type: ValueType): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    const frags = columnConstraintFragments(type, '"v"').join(' ');
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, "v" TEXT ${frags}) STRICT`);
    return db;
  }

  it('accepts NULL for nullable decimals and keeps rejecting bad non-null values', () => {
    const db = table({ type: 'decimal', precision: 5, scale: 2, nullable: true });
    db.prepare('INSERT INTO t (id, "v") VALUES (1, NULL)').run();
    db.prepare('INSERT INTO t (id, "v") VALUES (2, ?)').run('123.45');
    expect(() => db.prepare('INSERT INTO t (id, "v") VALUES (3, ?)').run('1234567.89')).toThrow(
      /CHECK constraint failed/,
    );
    db.close();
  });

  it('still rejects NULL for non-nullable decimals', () => {
    const db = table({ type: 'decimal', precision: 5, scale: 2 });
    expect(() => db.prepare('INSERT INTO t (id, "v") VALUES (1, NULL)').run()).toThrow(
      /NOT NULL|CHECK constraint failed/,
    );
    db.close();
  });
});

describe('value codecs — timestamp / date', () => {
  it('stores 24-char UTC so lexicographic order equals chronological', () => {
    const t: ValueType = { type: 'timestamp' };
    const a = encodeValue(t, new Date('2020-01-01T00:00:00.000Z')) as string;
    const b = encodeValue(t, new Date('2020-01-01T00:00:00.001Z')) as string;
    const c = encodeValue(t, new Date('2021-06-15T12:34:56.789Z')) as string;
    expect(a).toBe('2020-01-01T00:00:00.000Z');
    expect(a.length).toBe(24);
    expect([a, c, b].sort()).toEqual([a, b, c]);
  });

  it('rejects offset strings; Date objects normalize to Z', () => {
    const t: ValueType = { type: 'timestamp' };
    expect(() => encodeValue(t, '2020-01-01T00:00:00.000+00:00')).toThrow(PlatformError);
    expect(() => encodeValue(t, '2020-01-01T05:00:00.000-05:00')).toThrow(PlatformError);
    const d = new Date('2020-01-01T05:00:00.000-05:00');
    expect(encodeValue(t, d)).toBe('2020-01-01T10:00:00.000Z');
  });

  it('rejects leap/invalid dates', () => {
    expect(() => encodeValue({ type: 'date' }, '2021-02-29')).toThrow(PlatformError);
    expect(() => encodeValue({ type: 'date' }, '2020-13-01')).toThrow(PlatformError);
    expect(encodeValue({ type: 'date' }, '2020-02-29')).toBe('2020-02-29');
    expect(() => encodeValue({ type: 'timestamp' }, '2020-02-30T00:00:00.000Z')).toThrow(
      PlatformError,
    );
  });
});

describe('column constraints', () => {
  it('emits CHECK fragments from validated params only', () => {
    expect(columnConstraintFragments({ type: 'boolean' }).join(' ')).toMatch(/IN \(0, 1\)/);
    expect(columnConstraintFragments({ type: 'json' }).join(' ')).toMatch(/json_valid/);
    expect(columnConstraintFragments({ type: 'text', maxLength: 10 }).join(' ')).toMatch(
      /length\(value\) <= 10/,
    );
    expect(() => columnConstraintFragments({ type: 'decimal', precision: 2, scale: 5 })).toThrow(
      PlatformError,
    );
  });
});
