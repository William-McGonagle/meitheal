import { describe, expect, it } from 'vitest';
import { BANNED_PROP_KEYS, validateUiTree } from '../src/index.js';
import { box, text } from './helpers.js';

describe('banned constructs', () => {
  for (const key of [
    'className',
    'style',
    'dangerouslySetInnerHTML',
    'class',
    'css',
    'innerHTML',
  ]) {
    it(`rejects ${key}`, () => {
      expect(BANNED_PROP_KEYS.has(key) || key === 'style' || key === 'className').toBe(true);
      const r = validateUiTree({
        type: 'Box',
        props: { [key]: key === 'style' ? { color: 'red' } : 'evil' },
        children: [text('ok')],
      });
      expect(r.ok).toBe(false);
      expect(r.diagnostics.some((d) => d.code === 'BANNED_PROP' || d.code === 'UNKNOWN_PROP')).toBe(
        true,
      );
    });
  }

  it('rejects onClick as a string event handler', () => {
    const r = validateUiTree(box([{ type: 'Button', props: { label: 'X', onClick: 'alert(1)' } }]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'BANNED_PROP' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects arbitrary onMouseOver handlers', () => {
    const r = validateUiTree(
      box([{ type: 'Button', props: { label: 'X', onMouseOver: { action: 'x' } } }]),
    );
    expect(r.ok).toBe(false);
  });

  it('rejects unknown component types (script/iframe/img)', () => {
    for (const type of ['script', 'iframe', 'img', 'object', 'embed', 'Markdown', 'div']) {
      const r = validateUiTree({ type, props: {}, children: [] });
      expect(r.ok).toBe(false);
      expect(r.diagnostics.some((d) => d.code === 'UNKNOWN_TYPE')).toBe(true);
    }
  });

  it('rejects bare Image without allowlisted source/alt', () => {
    const r = validateUiTree({ type: 'Image', props: {}, children: [] });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNKNOWN_TYPE')).toBe(false);
    expect(
      r.diagnostics.some(
        (d) => d.code === 'IMAGE_SOURCE' || d.code === 'A11Y_LABEL' || d.code === 'INVALID_PROPS',
      ),
    ).toBe(true);
  });

  it('rejects javascript: URLs on Link', () => {
    const r = validateUiTree(
      box([{ type: 'Link', props: { href: 'javascript:alert(1)', label: 'x' } }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_URL')).toBe(true);
  });

  it('rejects data: URLs on Link', () => {
    const r = validateUiTree(
      box([{ type: 'Link', props: { href: 'data:text/html,<script>', label: 'x' } }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_URL')).toBe(true);
  });

  it('rejects protocol-relative URLs', () => {
    const r = validateUiTree(
      box([{ type: 'Link', props: { href: '//evil.example/x', label: 'x' } }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_URL')).toBe(true);
  });

  it('rejects http external links even with external flag', () => {
    const r = validateUiTree(
      box([{ type: 'Link', props: { href: 'http://example.com', label: 'x', external: true } }]),
      { allowExternalHttpsLinks: true },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects external https when host flag is off', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Link',
          props: { href: 'https://example.com', label: 'x', external: true },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_URL')).toBe(true);
  });

  it('allows external https when host flag is on', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Link',
          props: { href: 'https://example.com/docs', label: 'Docs', external: true },
        },
      ]),
      { allowExternalHttpsLinks: true },
    );
    expect(r.ok).toBe(true);
  });

  it('allows internal routes', () => {
    expect(
      validateUiTree(box([{ type: 'Link', props: { href: '/settings', label: 'Settings' } }])).ok,
    ).toBe(true);
  });
});
