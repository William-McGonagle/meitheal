import { describe, expect, it } from 'vitest';
import { sanitizeText, validateUiTree } from '../src/index.js';
import { box, button, form, text, textInput } from './helpers.js';

describe('validateUiTree', () => {
  it('never throws on null/array/primitive', () => {
    for (const bad of [null, undefined, 1, 'x', [], true]) {
      expect(() => validateUiTree(bad)).not.toThrow();
      expect(validateUiTree(bad).ok).toBe(false);
    }
  });

  it('rejects duplicate sibling keys', () => {
    const r = validateUiTree(
      box([
        { id: 'a', type: 'Text', props: { content: '1' } },
        { id: 'a', type: 'Text', props: { content: '2' } },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_KEY')).toBe(true);
  });

  it('allows same id in different branches', () => {
    const r = validateUiTree(
      box([
        box([{ id: 'shared', type: 'Text', props: { content: '1' } }], 'left'),
        box([{ id: 'shared', type: 'Text', props: { content: '2' } }], 'right'),
      ]),
    );
    expect(r.ok).toBe(true);
  });

  it('rejects undeclared actions when declaredActions is supplied', () => {
    const r = validateUiTree(box([button('Save', 'save')]), {
      declaredActions: new Set(['cancel']),
    });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNDECLARED_ACTION')).toBe(true);
  });

  it('accepts declared actions', () => {
    const r = validateUiTree(box([button('Save', 'save')]), {
      declaredActions: new Set(['save']),
    });
    expect(r.ok).toBe(true);
  });

  it('collects multiple diagnostics in one pass', () => {
    const r = validateUiTree({
      type: 'Box',
      props: { className: 'x' },
      children: [
        { type: 'iframe', props: {} },
        { type: 'Button', props: {} },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects control characters in text', () => {
    const r = validateUiTree(box([text('hello\u0000world')]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_TEXT' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('sanitizeText strips controls and truncates', () => {
    expect(sanitizeText('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeText('x'.repeat(10), 4)).toBe('xxxx');
    expect(sanitizeText(null)).toBe('');
  });

  it('XSS corpus strings are accepted as inert plain text', () => {
    const corpus = [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      '{{constructor.constructor("alert(1)")()}}',
      '<svg/onload=alert(1)>',
      '\';alert(String.fromCharCode(88,83,83))//\';alert(String.fromCharCode(88,83,83))//";alert(String.fromCharCode(88,83,83))//";alert(String.fromCharCode(88,83,83))//--></SCRIPT>">\'><SCRIPT>alert(String.fromCharCode(88,83,83))</SCRIPT>',
    ];
    for (const payload of corpus) {
      const r = validateUiTree(box([text(payload)]));
      expect(r.ok).toBe(true);
    }
  });

  it('nested form makes inputs valid', () => {
    expect(validateUiTree(form([textInput('n', 'Name')], 'submit')).ok).toBe(true);
  });
});
