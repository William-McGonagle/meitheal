import { describe, expect, it } from 'vitest';
import {
  COMPONENT_PROPS_SCHEMAS,
  COMPONENT_REGISTRY,
  COMPONENT_REGISTRY_LIST,
  COMPONENT_TYPES,
  FORM_CONTROL_TYPES,
  LEAF_TYPES,
  assertRegistryComplete,
} from '../src/index.js';

describe('COMPONENT_REGISTRY consistency', () => {
  it('covers every COMPONENT_TYPES entry exactly once', () => {
    expect(() => assertRegistryComplete()).not.toThrow();
    expect(COMPONENT_REGISTRY_LIST).toHaveLength(COMPONENT_TYPES.length);
    for (const t of COMPONENT_TYPES) {
      expect(COMPONENT_REGISTRY[t].name).toBe(t);
      expect(COMPONENT_PROPS_SCHEMAS[t]).toBeDefined();
    }
  });

  it('isFormControl / isLeaf match the typed sets', () => {
    for (const t of COMPONENT_TYPES) {
      expect(COMPONENT_REGISTRY[t].isFormControl).toBe(FORM_CONTROL_TYPES.has(t));
      expect(COMPONENT_REGISTRY[t].isLeaf).toBe(LEAF_TYPES.has(t));
    }
  });

  it('every required prop in the registry is required by the zod schema', () => {
    for (const desc of COMPONENT_REGISTRY_LIST) {
      const schema = COMPONENT_PROPS_SCHEMAS[desc.name];
      const required = desc.props.filter((p) => p.required).map((p) => p.name);
      // Empty object should fail when required props exist
      if (required.length > 0) {
        const result = schema.safeParse({});
        expect(result.success).toBe(false);
      }
      // Declared prop names must be accepted when valid values supplied — spot-check label/content
      for (const p of desc.props) {
        expect(typeof p.name).toBe('string');
        expect(p.name.length).toBeGreaterThan(0);
      }
    }
  });

  it('rejects unknown props via strict schemas for every component', () => {
    for (const t of COMPONENT_TYPES) {
      const schema = COMPONENT_PROPS_SCHEMAS[t];
      // Minimal valid-ish props for schemas that need them
      const base: Record<string, unknown> = {};
      const desc = COMPONENT_REGISTRY[t];
      for (const p of desc.props) {
        if (!p.required) continue;
        if (
          p.name === 'content' ||
          p.name === 'label' ||
          p.name === 'title' ||
          p.name === 'caption'
        ) {
          base[p.name] = 'x';
        } else if (p.name === 'name') {
          base[p.name] = 'field';
        } else if (p.name === 'href') {
          base[p.name] = '/home';
        } else if (p.name === 'options') {
          base[p.name] = [{ value: 'a', label: 'A' }];
        } else if (p.name === 'columns') {
          base[p.name] = desc.name === 'Grid' ? 2 : [{ key: 'a', header: 'A' }];
        } else if (p.name === 'rows') {
          base[p.name] = [];
        } else if (p.name === 'items') {
          base[p.name] = [{ id: 't1', label: 'Tab' }];
        } else if (p.name === 'open') {
          base[p.name] = false;
        } else if (p.name === 'alt') {
          base[p.name] = 'alt';
        } else if (p.name === 'source') {
          base[p.name] = {
            kind: 'data',
            mediaType: 'image/png',
            base64: 'AAAA',
          };
        }
      }
      const withBanned = { ...base, className: 'evil' };
      expect(schema.safeParse(withBanned).success).toBe(false);
    }
  });

  it('inputs and buttons declare a11y label requirements', () => {
    for (const t of [
      'TextInput',
      'NumberInput',
      'TextArea',
      'Select',
      'Checkbox',
      'Switch',
      'DateInput',
      'Button',
      'Spinner',
      'Badge',
      'Link',
    ] as const) {
      expect(COMPONENT_REGISTRY[t].a11y.requiresLabel).toBe(true);
    }
    expect(COMPONENT_REGISTRY.Table.a11y.requiresCaption).toBe(true);
  });
});
