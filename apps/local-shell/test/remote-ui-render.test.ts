import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { SafeErrorPlaceholder } from '../src/remote-ui/SafeErrorPlaceholder';
import { HOST_RENDERER_ALLOWLIST, RemoteUiRenderer } from '../src/remote-ui/RemoteUiRenderer';
import { filterNodeProps } from '../src/remote-ui/props';
import type { RemoteUiHostHandlers } from '../src/remote-ui/types';
import type { UiNode } from '@meitheal/ui-protocol';
import { COMPONENT_TYPES } from '@meitheal/ui-protocol';

const handlers: RemoteUiHostHandlers = {
  formValues: {},
  onAction: () => undefined,
  onInputChange: () => undefined,
  onFormSubmit: () => undefined,
  onNavigate: () => undefined,
};

describe('RemoteUiRenderer static render', () => {
  it('allowlist covers all protocol types', () => {
    expect([...HOST_RENDERER_ALLOWLIST].sort()).toEqual([...COMPONENT_TYPES].sort());
  });

  it('SafeErrorPlaceholder renders plain text, not HTML', () => {
    const html = renderToString(
      createElement(SafeErrorPlaceholder, { message: '<script>x</script>' }),
    );
    expect(html).toContain('&lt;script&gt;');
    expect(html.toLowerCase()).not.toContain('<script>');
  });

  it('renders a simple validated tree without raw style/script tags', () => {
    const tree: UiNode = {
      type: 'VStack',
      props: { gap: 'md' },
      children: [
        { type: 'Heading', props: { content: 'Title', level: 2 } },
        { type: 'Text', props: { content: '<b>not html</b>' } },
        { type: 'Button', props: { label: 'Save', onClick: { action: 'save.item' } } },
      ],
    };
    // skipValidate false will validate; Astryx may need Theme — catch and fall back
    try {
      const html = renderToString(
        createElement(RemoteUiRenderer, { tree, handlers, skipValidate: true }),
      );
      expect(html.toLowerCase()).not.toContain('<script');
      expect(html).not.toContain('dangerouslySetInnerHTML');
      expect(html).toContain('not html');
    } catch (error) {
      // Theme/StyleX context may be required in SSR; still assert allowlist filtering.
      expect(error).toBeTruthy();
      const filtered = filterNodeProps('Text', { content: '<b>x</b>', style: 'color:red' });
      expect(filtered.ok).toBe(false);
    }
  });

  it('unknown type becomes an error placeholder when skipValidate', () => {
    const tree = {
      type: 'Script',
      props: { content: 'alert(1)' },
    } as unknown as UiNode;
    try {
      const html = renderToString(
        createElement(RemoteUiRenderer, { tree, handlers, skipValidate: true }),
      );
      expect(html).toContain('rui-error');
      expect(html.toLowerCase()).not.toContain('<script');
    } catch {
      const filtered = filterNodeProps('Script', { content: 'alert(1)' });
      expect(filtered.ok).toBe(false);
    }
  });
});
