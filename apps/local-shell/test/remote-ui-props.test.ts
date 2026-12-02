import { describe, expect, it } from 'vitest';
import {
  ALLOWLISTED_TYPES,
  filterNodeProps,
  isBannedPropKey,
  looksLikeHtmlOrScript,
} from '../src/remote-ui/props';
import { HOST_RENDERER_ALLOWLIST } from '../src/remote-ui/RemoteUiRenderer';
import { COMPONENT_TYPES } from '@meitheal/ui-protocol';

describe('allowlist / prop filter', () => {
  it('allowlists every protocol component type exactly once', () => {
    expect(ALLOWLISTED_TYPES.size).toBe(COMPONENT_TYPES.length);
    for (const t of COMPONENT_TYPES) {
      expect(ALLOWLISTED_TYPES.has(t)).toBe(true);
      expect(HOST_RENDERER_ALLOWLIST.has(t)).toBe(true);
    }
  });

  it('rejects unknown component types', () => {
    const r = filterNodeProps('Script', { content: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('UNKNOWN_TYPE');
  });

  it('rejects iframe-like unknown types', () => {
    for (const t of ['iframe', 'script', 'object', 'embed', 'RawHtml', 'Markdown']) {
      const r = filterNodeProps(t, {});
      expect(r.ok, t).toBe(false);
    }
  });

  it('rejects banned style/class/html props', () => {
    for (const key of [
      'style',
      'className',
      'class',
      'css',
      'dangerouslySetInnerHTML',
      'innerHTML',
      'html',
      'src',
      '__html',
      '__proto__',
    ]) {
      expect(isBannedPropKey(key), key).toBe(true);
      const r = filterNodeProps('Text', { content: 'hi', [key]: 'evil' });
      expect(r.ok, key).toBe(false);
      if (!r.ok) expect(['BANNED_PROP', 'UNKNOWN_PROP', 'INVALID_PROPS']).toContain(r.code);
    }
  });

  it('rejects unknown props on known components', () => {
    const r = filterNodeProps('Button', { label: 'Go', onMouseOver: 'alert(1)' });
    expect(r.ok).toBe(false);
  });

  it('rejects string event handlers', () => {
    expect(isBannedPropKey('onMouseOver')).toBe(true);
    expect(isBannedPropKey('onClick')).toBe(false);
  });

  it('accepts valid Text props and drops nothing required', () => {
    const r = filterNodeProps('Text', { content: 'Hello', variant: 'body' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.props['content']).toBe('Hello');
      expect(r.props['variant']).toBe('body');
    }
  });

  it('accepts Dialog with host-owned open', () => {
    const r = filterNodeProps('Dialog', {
      title: 'Confirm',
      open: true,
      onClose: { action: 'close.dialog' },
    });
    expect(r.ok).toBe(true);
  });

  it('detects hostile-looking text without interpreting it', () => {
    expect(looksLikeHtmlOrScript('<script>alert(1)</script>')).toBe(true);
    expect(looksLikeHtmlOrScript('javascript:alert(1)')).toBe(true);
    expect(looksLikeHtmlOrScript('plain text')).toBe(false);
  });

  it('rejects non-object props', () => {
    expect(filterNodeProps('Text', null).ok).toBe(false);
    expect(filterNodeProps('Text', []).ok).toBe(false);
  });
});
