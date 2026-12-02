import { describe, expect, it } from 'vitest';
import { Banner, Box, Slot, Text, composeSlots } from '../src/index.js';

describe('composeSlots', () => {
  it('fills slots with contributions and keeps host structure', () => {
    const host = Box({
      id: 'root',
      children: [
        Text({ id: 'title', content: 'Host' }),
        Slot('sidebar', { fallback: Text({ id: 'empty', content: 'none' }) }),
      ],
    });
    const { tree, isolated } = composeSlots(host, [
      {
        key: 'notes.ext.panel',
        slotId: 'sidebar',
        title: 'Notes',
        tree: Text({ id: 'n', content: 'hello' }),
      },
    ]);
    expect(isolated).toEqual([]);
    expect(JSON.stringify(tree)).toContain('hello');
    expect(JSON.stringify(tree)).toContain('Host');
    expect(JSON.stringify(tree)).not.toContain('none');
  });

  it('isolates a throwing/null contribution without dropping the host', () => {
    const host = Box({
      id: 'root',
      children: [Slot('sidebar'), Text({ id: 'ok', content: 'still here' })],
    });
    const { tree, isolated } = composeSlots(host, [
      {
        key: 'bad.ext.panel',
        slotId: 'sidebar',
        title: 'Broken',
        tree: null,
        error: 'extension exploded',
      },
      {
        key: 'good.ext.panel',
        slotId: 'sidebar',
        title: 'Good',
        tree: Text({ id: 'g', content: 'good' }),
      },
    ]);
    expect(isolated).toHaveLength(1);
    expect(isolated[0]?.reason).toMatch(/exploded/);
    const json = JSON.stringify(tree);
    expect(json).toContain('still here');
    expect(json).toContain('good');
    expect(json).toContain('Broken unavailable');
    expect(json).not.toContain('extension exploded');
  });

  it('isolates accepts violations and namespaces colliding host ids', () => {
    const host = Box({
      id: 'root',
      children: [Slot('toolbar'), Text({ id: 'shared', content: 'host' })],
    });
    const { tree, isolated } = composeSlots(host, [
      {
        key: 'x.bad-toolbar',
        slotId: 'toolbar',
        title: 'Bad',
        tree: Box({
          id: 'tb',
          children: [Text({ id: 'nope', content: 'not allowed in a toolbar' })],
        }),
        accepts: ['Box', 'Button'],
      },
      {
        key: 'x.collide',
        slotId: 'toolbar',
        title: 'Collide',
        tree: Text({ id: 'shared', content: 'dup' }),
        accepts: ['Text'],
      },
    ]);
    expect(isolated.map((i) => i.key).join(' ')).toMatch(/bad-toolbar/);
    expect(isolated.map((i) => i.reason).join(' ')).toMatch(/not accepted/);
    expect(isolated.some((i) => i.key.includes('collide'))).toBe(false);
    const json = JSON.stringify(tree);
    expect(json).not.toContain('not allowed in a toolbar');
    expect(json).toContain('host');
    expect(json).toContain('dup'); // namespaced under the contribution wrapper
    expect(json).toMatch(/contrib-x-collide/);
  });

  it('keeps fallback when a slot has no contributions', () => {
    const host = Slot('toolbar', {
      fallback: Banner({ id: 'fb', title: 'Empty toolbar' }),
    });
    const { tree } = composeSlots(host, []);
    expect(JSON.stringify(tree)).toContain('Empty toolbar');
  });
});
