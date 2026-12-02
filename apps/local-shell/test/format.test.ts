import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CELL_MAX,
  formatBytes,
  formatCellValue,
  formatDateTime,
  NULL_LABEL,
  sanitizeText,
  truncateText,
} from '../src/format';

describe('formatCellValue / sanitizeText (hostile values stay plain text)', () => {
  it('renders script and HTML as plain strings without interpreting markup', () => {
    const script = '<script>alert(1)</script>';
    const html = '<img src=x onerror=alert(1)>';
    expect(formatCellValue(script)).toBe(script);
    expect(formatCellValue(html)).toBe(html);
    expect(formatCellValue(script)).not.toMatch(/^\s*$/);
    // Callers must use React text nodes; the formatter never wraps in tags.
    expect(formatCellValue(script).includes('<script>')).toBe(true);
  });

  it('shows null distinctly and keeps booleans / numbers as text', () => {
    expect(formatCellValue(null)).toBe(NULL_LABEL);
    expect(formatCellValue(undefined)).toBe(NULL_LABEL);
    expect(formatCellValue(true)).toBe('true');
    expect(formatCellValue(false)).toBe('false');
    expect(formatCellValue(42)).toBe('42');
  });

  it('keeps bigint and decimal wire strings as strings', () => {
    expect(formatCellValue('9007199254740993')).toBe('9007199254740993');
    expect(formatCellValue('12.50')).toBe('12.50');
    expect(formatCellValue(10n)).toBe('10');
  });

  it('stringifies JSON compactly', () => {
    expect(formatCellValue({ a: 1, b: ['x'] })).toBe('{"a":1,"b":["x"]}');
    expect(formatCellValue([1, null, 'z'])).toBe('[1,null,"z"]');
  });

  it('truncates huge strings', () => {
    const huge = 'a'.repeat(DEFAULT_CELL_MAX + 50);
    const out = formatCellValue(huge);
    expect(out.length).toBe(DEFAULT_CELL_MAX);
    expect(out.endsWith('…')).toBe(true);
    expect(truncateText('hello', 5)).toBe('hello');
    expect(truncateText('hello!', 5)).toBe('hell…');
  });

  it('escapes control characters and RTL / bidi overrides safely', () => {
    expect(sanitizeText('a\u0000b')).toBe('a\\u0000b');
    expect(sanitizeText('x\u007Fy')).toBe('x\\u007fy');
    expect(sanitizeText('\u202Esecret')).toBe('\\u202esecret');
    expect(sanitizeText('\u2066open')).toBe('\\u2066open');
    expect(formatCellValue('hi\nthere')).toBe('hi\\u000athere');
  });
});

describe('formatBytes / formatDateTime', () => {
  it('formats sizes and null', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
  });

  it('formats parseable timestamps', () => {
    const out = formatDateTime('2024-01-02T03:04:05.000Z');
    expect(out).toContain('2024-01-02');
    expect(formatDateTime('')).toBe('—');
  });
});
