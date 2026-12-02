import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { MAX_CHILDREN_PER_NODE, validateUiTree } from '@meitheal/ui-protocol';
import { Box, Button, Form, Heading, Table, Text, TextInput, action, bind } from '../src/index.js';
import { z } from 'zod';

describe('rejects unsafe / unknown props', () => {
  it('rejects HTML-ish text content', () => {
    expect(() => Text({ content: '<script>alert(1)</script>' })).toThrow(PlatformError);
    expect(() => Heading({ content: '<iframe src=x>' })).toThrow(PlatformError);
    expect(() => Button({ label: '<img onerror=x>' })).toThrow(PlatformError);
  });

  it('rejects javascript: in labels', () => {
    expect(() => Button({ label: 'javascript:alert(1)' })).toThrow(PlatformError);
  });

  it('rejects control characters', () => {
    expect(() => Text({ content: 'bad\u0000text' })).toThrow(PlatformError);
  });

  it('rejects unknown props via excess object cast', () => {
    expect(() =>
      Text({ content: 'ok', className: 'x' } as unknown as { content: string }),
    ).toThrow();
  });

  it('rejects oversized string', () => {
    const huge = 'a'.repeat(5000);
    expect(() => Text({ content: huge })).toThrow(PlatformError);
  });

  it('rejects leaf children', () => {
    expect(() =>
      Text({
        content: 'x',
        children: [Text({ content: 'no' })],
      } as never),
    ).toThrow();
  });

  it('rejects unbounded children', () => {
    const kids = Array.from({ length: MAX_CHILDREN_PER_NODE + 1 }, (_, i) =>
      Text({ id: `c${i}`, content: `n${i}` }),
    );
    expect(() => Box({ children: kids })).toThrow(PlatformError);
  });

  it('rejects empty required labels', () => {
    expect(() => Button({ label: '' })).toThrow(PlatformError);
  });

  it('rejects form control without name/bind', () => {
    expect(() => TextInput({ label: 'X' } as never)).toThrow(PlatformError);
  });

  it('rejects invalid table size', () => {
    expect(() =>
      Table({
        caption: 't',
        columns: [],
        rows: [],
      }),
    ).toThrow(PlatformError);
  });

  it('rejects invalid action id', () => {
    expect(() => action('NOT_VALID', z.undefined())).toThrow(PlatformError);
  });

  it('rejects invalid bind field', () => {
    expect(() => bind('123bad')).toThrow(PlatformError);
    expect(() => bind('ok', '__proto__.x')).toThrow(PlatformError);
  });

  it('rejects pollution keys on action args', () => {
    const a = action(
      'do.it',
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    );
    const polluted = JSON.parse('{"__proto__":{"x":1},"ok":true}') as Record<string, unknown>;
    expect(() => a.ref(polluted as never)).toThrow();
  });

  it('rejects style/className authoring props', () => {
    expect(() => Text({ content: 'ok', style: { color: 'red' } } as never)).toThrow(PlatformError);
    expect(() => Text({ content: 'ok', className: 'x' } as never)).toThrow(PlatformError);
    expect(() => Box({ dangerouslySetInnerHTML: { __html: 'x' } } as never)).toThrow(PlatformError);
  });

  it('rejects invalid token enums', () => {
    expect(() => Box({ padding: 'huge' as never, children: Text({ content: 'x' }) })).toThrow(
      PlatformError,
    );
  });
});

describe('Form context', () => {
  it('TextInput alone is invalid under protocol when not in Form', () => {
    const node = TextInput({ name: 'a', label: 'A' });
    const result = validateUiTree(node, { skipSerializedSize: true });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'FORM_CONTEXT')).toBe(true);
  });

  it('TextInput inside Form is valid', () => {
    const node = Form({ children: TextInput({ name: 'a', label: 'A' }) });
    expect(validateUiTree(node, { skipSerializedSize: true }).ok).toBe(true);
  });
});
