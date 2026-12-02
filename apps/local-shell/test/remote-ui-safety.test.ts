import { describe, expect, it } from 'vitest';
import { assertNoHostileMarkup, emitSafetyTree } from '../src/remote-ui/safety-emit';
import type { UiNode } from '@meitheal/ui-protocol';

function text(content: string): UiNode {
  return { type: 'Text', props: { content } };
}

describe('host safety emit (hostile trees)', () => {
  it('renders script-looking text as sanitized text only', () => {
    const tree: UiNode = {
      type: 'VStack',
      props: {},
      children: [text('<script>alert(1)</script>')],
    };
    const out = emitSafetyTree(tree);
    expect(out.serialized).toContain('&lt;script');
    expect(out.serialized.toLowerCase()).not.toMatch(/<script[\s>]/);
    assertNoHostileMarkup(out.serialized);
  });

  it('rejects javascript: link href as live anchors', () => {
    const tree: UiNode = {
      type: 'Link',
      props: { href: 'javascript:alert(1)', label: 'Click' },
    };
    const out = emitSafetyTree(tree);
    // Invalid props or non-live
    expect(out.root.error !== undefined || out.root.attrs['live-anchor'] === 'false').toBe(true);
  });

  it('keeps internal routes as host-handler navigations', () => {
    const tree: UiNode = {
      type: 'Link',
      props: { href: '/apps/demo', label: 'Demo' },
    };
    const out = emitSafetyTree(tree);
    expect(out.root.attrs['live-anchor']).toBe('host-handler');
    expect(out.root.attrs['route']).toBe('/apps/demo');
  });

  it('never emits style props from guest trees', () => {
    const tree = {
      type: 'Text',
      props: { content: 'x', style: { color: 'red' } },
    } as unknown as UiNode;
    const out = emitSafetyTree(tree);
    expect(out.root.error).toBeDefined();
    expect(out.serialized).not.toMatch(/style=/);
  });

  it('rejects __proto__ pollution keys', () => {
    const props = JSON.parse('{"content":"x","__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;
    const tree = { type: 'Text', props } as UiNode;
    const out = emitSafetyTree(tree);
    expect(out.root.error).toBeDefined();
  });

  it('rejects unknown component types as error placeholders', () => {
    const tree = { type: 'EvilWidget', props: { html: '<b>x</b>' } } as UiNode;
    const out = emitSafetyTree(tree);
    expect(out.root.type).toBe('Error');
    expect(out.errors.length).toBeGreaterThan(0);
  });

  it('keys table rows stably', () => {
    const tree: UiNode = {
      type: 'Table',
      props: {
        caption: 'People',
        rowKey: 'id',
        columns: [
          { key: 'id', header: 'ID' },
          { key: 'name', header: 'Name' },
        ],
        rows: [
          { id: 'a', name: 'Ann' },
          { id: 'b', name: 'Bob' },
        ],
      },
    };
    const out = emitSafetyTree(tree);
    expect(out.root.attrs['row-0']).toBe('a');
    expect(out.root.attrs['row-1']).toBe('b');
  });

  it('marks Dialog as host-owned with aria-modal', () => {
    const tree: UiNode = {
      id: 'dlg',
      type: 'Dialog',
      props: { title: 'Hello', open: true },
      children: [text('Body')],
    };
    const out = emitSafetyTree(tree);
    expect(out.root.attrs['host-dialog']).toBe('true');
    expect(out.root.attrs['aria-modal']).toBe('true');
    expect(out.root.attrs['open']).toBe('true');
  });

  it('enforces depth limits before emitting', () => {
    let node: UiNode = { type: 'Text', props: { content: 'leaf' } };
    for (let i = 0; i < 40; i++) {
      node = { type: 'Box', props: {}, children: [node] };
    }
    const out = emitSafetyTree(node);
    expect(out.errors.some((e) => e.includes('limit') || e.includes('depth'))).toBe(true);
  });

  it('fuzz: assorted hostile trees never emit live scripts/styles', () => {
    const hostile: UiNode[] = [
      { type: 'Text', props: { content: '<img src=x onerror=alert(1)>' } },
      {
        type: 'Button',
        props: { label: '<script>', onClick: { action: 'do.it' } },
      },
      {
        type: 'Heading',
        props: { content: 'javascript:void(0)', level: 1 },
      },
      {
        type: 'VStack',
        props: {},
        children: [
          {
            type: 'Link',
            props: { href: 'data:text/html,<script>', label: 'x', external: true },
          },
        ],
      },
      {
        type: 'Banner',
        props: { title: '</script><script>', description: 'onload=alert(1)' },
      },
    ];
    for (const tree of hostile) {
      const out = emitSafetyTree(tree);
      assertNoHostileMarkup(out.serialized);
      expect(out.serialized.toLowerCase()).not.toMatch(/<script[\s>]/);
      expect(out.serialized).not.toMatch(/\b(href|src)\s*=\s*["']?\s*javascript:/i);
    }
  });
});
