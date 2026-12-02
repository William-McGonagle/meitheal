import { describe, expect, it } from 'vitest';
import { commands } from '../src/cli/commands.js';
import { uiCommands } from '../src/ui/ui-commands.js';
import { createRunnerCapabilities } from '../src/runtime/runtime-info.js';

describe('ui commands and capability', () => {
  it('registers platform ui views and render', () => {
    expect(uiCommands.map((c) => c.path.join(' '))).toEqual(['ui views', 'ui render']);
    const paths = commands.map((c) => c.path.join(' '));
    expect(paths).toContain('ui views');
    expect(paths).toContain('ui render');
  });

  it('documents render --as option for testMode persona', () => {
    const render = uiCommands.find((c) => c.path.join(' ') === 'ui render');
    expect(render?.options?.as).toEqual({ type: 'string' });
    expect(render?.usage).toContain('--as');
  });

  it('flips ui capability to available', async () => {
    const registry = createRunnerCapabilities();
    const discovery = await registry.discover(undefined);
    const ui = discovery.capabilities.find((c) => c.id === 'ui');
    expect(ui).toMatchObject({
      id: 'ui',
      version: '1.0.0',
      status: 'available',
      modes: ['shell', 'cli'],
    });
  });
});
