import { describe, expect, it } from 'vitest';
import { splitSlotProps } from '../src/react/slot-props.js';

describe('splitSlotProps', () => {
  it('keeps JSON data and strips functions / reserved keys', () => {
    const onNoteAdded = () => 'ok';
    const { data, callbacks, callbackIds } = splitSlotProps({
      id: 'sidebar',
      children: null,
      customer: { id: 'c1', name: 'Acme' },
      count: 2,
      onNoteAdded,
    });
    expect(data).toEqual({ customer: { id: 'c1', name: 'Acme' }, count: 2 });
    expect(callbackIds).toEqual(['onNoteAdded']);
    expect(callbacks.onNoteAdded?.()).toBe('ok');
  });

  it('drops React-like elements', () => {
    const el = { $$typeof: Symbol.for('react.element'), type: 'div', props: {} };
    const { data, callbackIds } = splitSlotProps({ dog: el, label: 'x' });
    expect(data).toEqual({ label: 'x' });
    expect(callbackIds).toEqual([]);
  });
});
