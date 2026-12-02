import { describe, expect, it } from 'vitest';
import {
  canSelectPersona,
  defaultInputJson,
  filterLogs,
  formatInvokeResult,
  formatSchemaSummary,
  type FunctionCatalogDetail,
} from '../src/functions-model';

describe('functions-model', () => {
  it('allows persona selection only in testMode', () => {
    expect(canSelectPersona(true)).toBe(true);
    expect(canSelectPersona(false)).toBe(false);
  });

  it('formats schema summaries and default input JSON', () => {
    expect(
      formatSchemaSummary({
        type: 'object',
        title: null,
        propertyKeys: ['msg', 'n'],
        required: ['msg'],
      }),
    ).toBe('object { msg*, n }');

    const detail: FunctionCatalogDetail = {
      contractId: 'notes.echo',
      version: '1.0.0',
      appId: 'notes',
      appVersion: '1.0.0',
      effects: ['read'],
      idempotent: true,
      deadlineMs: 30_000,
      maxDeadlineMs: 900_000,
      declaredGrants: [],
      inputSchema: {
        type: 'object',
        title: null,
        propertyKeys: ['msg'],
        required: ['msg'],
      },
      outputSchema: {
        type: 'object',
        title: null,
        propertyKeys: ['msg'],
        required: [],
      },
      inputSchemaFull: { type: 'object', properties: { msg: { type: 'string' } } },
      outputSchemaFull: { type: 'object' },
      errors: [],
      requires: [],
    };
    expect(defaultInputJson(detail)).toContain('"msg"');
  });

  it('formats invoke results and filters logs', () => {
    expect(
      formatInvokeResult({
        ok: true,
        output: { msg: 'hi' },
        correlationId: 'cor_1',
      }),
    ).toContain('cor_1');
    expect(
      formatInvokeResult({
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'nope' },
      }),
    ).toContain('PERMISSION_DENIED');

    const logs = filterLogs(
      [
        { at: 'a', level: 'info', message: '1', contractId: 'a.fn', correlationId: 'c1' },
        { at: 'b', level: 'info', message: '2', contractId: 'b.fn', correlationId: 'c2' },
      ],
      { contractId: 'a.fn' },
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toBe('1');
  });
});
